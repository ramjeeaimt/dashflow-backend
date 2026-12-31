import { Injectable, NotFoundException,
  ForbiddenException, BadRequestException, ConflictException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, Brackets, In, Between, LessThanOrEqual, MoreThanOrEqual, IsNull } from 'typeorm';
import { Payroll } from './entities/payroll.entity';
import { Expense } from './entities/expense.entity';
import { Company } from '../companies/company.entity';
import { Project } from '../projects/entities/project.entity';
import { Employee } from '../employees/employee.entity';
import { Attendance } from '../attendance/attendance.entity';
import { User } from '../users/user.entity';
import { Leave } from '../leaves/leave.entity';
import { LeaveType } from '../hr/hr.entities';
import { EmployeeExit } from '../offboarding/employee-exit.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { PayrollExtrasService } from '../hr/payroll-extras.service';
import { HrContext } from '../hr/hr.common';
import { AuditLogService } from '../audit-logs/audit-log.service';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
let chromium: any;
try {
  chromium = require('@sparticuz/chromium');
} catch {
  // Gracefully handle serverless environments without chromium
}
const PDFDocument = require('pdfkit');

function toDateString(value: Date | string): string {
  if (!value) return '';
  if (typeof value === 'string') return value.slice(0, 10);
  return value.toLocaleDateString('en-CA');
}

function addDaysIso(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// "Today" in IST, matching how the rest of the app treats dates
/** Payslip PDF: what the admin's HTML may load (public https images, fonts and styles only). */
const isSafePdfAsset = (url: string, type: string): boolean => {
  if (url.startsWith('data:') || url === 'about:blank') return true;
  if (!['image', 'font', 'stylesheet'].includes(type)) return false;
  let host = '';
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:') return false;
    host = u.hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return false;
  if (/^\d+(\.\d+){3}$/.test(host) || host.includes(':') || host.startsWith('[')) return false; // raw IP addresses
  return true;
};
const todayIst = () => new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);

// Exits whose last working day is fixed: still serving notice, or gone.
const DECIDED_EXIT_STATUSES = ['notice_period', 'completed'];
// Employee statuses an exit leaves behind (see OffboardingService.complete).
const EXITED_EMPLOYEE_STATUSES = ['inactive', 'terminated'];
// Hold types the generator sets itself, so it recomputes them on regenerate.
const AUTO_HOLD_TYPES = ['exit_final', 'joining_security'];

export type SalaryHoldState = 'until_exit' | 'waiting' | 'due' | 'no_date' | 'released';

@Injectable()
export class FinanceService {
  constructor(
    @InjectRepository(Payroll)
    private readonly payrollRepository: Repository<Payroll>,

    @InjectRepository(Expense)
    private readonly expenseRepository: Repository<Expense>,

    @InjectRepository(Company)
    private readonly companyRepository: Repository<Company>,

    @InjectRepository(Employee)
    private readonly employeeRepository: Repository<Employee>,

    @InjectRepository(Attendance)
    private readonly attendanceRepository: Repository<Attendance>,

    @InjectRepository(User)
    private readonly userRepository: Repository<User>,

    @InjectRepository(Leave)
    private readonly leaveRepository: Repository<Leave>,

    // Read-only: last working day of leaving employees (owned by offboarding)
    @InjectRepository(EmployeeExit)
    private readonly exitRepository: Repository<EmployeeExit>,

    private readonly notificationsService: NotificationsService,

    // Statutory deductions, loan recovery, claim reimbursement (hr module)
    private readonly payrollExtras: PayrollExtrasService,

    // Per-company HR settings (e.g. allowReopenPayslips)
    private readonly hrContext: HrContext,

    private readonly auditLogs: AuditLogService,

  ) { }

  // Exchange rates relative to 1 USD
  private readonly rates = {
    USD: 1,
    INR: 93.5,
    GBP: 0.78,
    EUR: 0.92,
    AED: 3.67
  };

  /** Currency code in upper case, or an error when there is no rate for it. */
  private knownCurrency(code: any, fallback = 'INR'): string {
    const c = String(code || fallback).trim().toUpperCase();
    if (!this.rates[c]) {
      throw new BadRequestException(`Currency ${c} is not supported. Use ${Object.keys(this.rates).join(', ')}.`);
    }
    return c;
  }

  /**
   * Converts an amount from source currency to target currency. Both must be
   * known (see knownCurrency); an unknown one is no longer read as USD.
   */
  private convert(amount: number, from: string = 'USD', to: string = 'USD'): number {
    const fromRate = this.rates[String(from || 'INR').toUpperCase()];
    const toRate = this.rates[String(to || 'INR').toUpperCase()];
    if (!fromRate || !toRate) return NaN;
    // Convert to USD first, then to target
    const inUsd = amount / fromRate;
    return parseFloat((inUsd * toRate).toFixed(2));
  }

  // ── Exits & salary hold helpers ──────────────────────────────────────

  /** Latest decided exit (with a last working day) per employee. */
  private async decidedExitsByEmployee(employeeIds: string[]): Promise<Map<string, EmployeeExit>> {
    const map = new Map<string, EmployeeExit>();
    if (!employeeIds.length) return map;
    const exits = await this.exitRepository.find({
      where: { employeeId: In(employeeIds), status: In(DECIDED_EXIT_STATUSES) },
      order: { createdAt: 'ASC' },
    });
    // ASC order + overwrite = the newest exit wins
    for (const e of exits) if (e.lastWorkingDay) map.set(e.employeeId, e);
    return map;
  }

  private isExitedStatus(status?: string | null) {
    return EXITED_EMPLOYEE_STATUSES.includes(String(status || 'active').toLowerCase());
  }

  /**
   * Payslips may be sent to active employees, and to people who left through
   * the exit process (their final salary is still owed). Anyone else who was
   * switched off by hand stays blocked.
   */
  private async assertCanSendTo(employee?: Employee | null) {
    if (!employee) return;
    const status = String(employee.status || 'active').toLowerCase();
    if (status === 'active') return;
    if (this.isExitedStatus(status)) {
      const exits = await this.decidedExitsByEmployee([employee.id]);
      if (exits.has(employee.id)) return;
    }
    throw new BadRequestException('Cannot send payslip to an inactive employee. Please activate the employee first.');
  }

  /**
   * Hold that the company policy puts on a freshly generated payslip.
   * Returns null when no policy hold applies.
   */
  private policyHold(
    emp: Employee,
    exit: EmployeeExit | undefined,
    month: number,
    year: number,
    netSalary: number,
    perDay: number,
  ): Pick<Payroll, 'holdType' | 'heldAmount' | 'holdReleaseDate'> | null {
    const company: any = emp.company || {};
    const releaseDays = Number(company.holdReleaseDays ?? 45);

    // Final month(s) of a leaving employee: hold the full payslip
    const exitHoldMonths = Number(company.exitHoldMonths) || 0;
    if (exitHoldMonths > 0 && exit?.lastWorkingDay) {
      const [ly, lm] = exit.lastWorkingDay.split('-').map(Number);
      const lwdIdx = ly * 12 + lm;
      const idx = year * 12 + month;
      if (idx <= lwdIdx && idx > lwdIdx - exitHoldMonths) {
        return {
          holdType: 'exit_final',
          heldAmount: netSalary,
          holdReleaseDate: addDaysIso(exit.lastWorkingDay, releaseDays),
        };
      }
    }

    // Joining month: keep N days of salary as security
    const joiningHoldDays = Number(company.joiningHoldDays) || 0;
    if (joiningHoldDays > 0 && emp.hireDate) {
      const [hy, hm] = toDateString(emp.hireDate).split('-').map(Number);
      if (hy === year && hm === month) {
        const held = Math.min(netSalary, Math.round(perDay * joiningHoldDays));
        if (held > 0) {
          return {
            holdType: 'joining_security',
            heldAmount: held,
            holdReleaseDate: exit?.lastWorkingDay ? addDaysIso(exit.lastWorkingDay, releaseDays) : null,
          };
        }
      }
    }
    return null;
  }

  /** Release date of a hold, filling in the exit date when it became known later. */
  private resolveReleaseDate(p: Payroll, exit: EmployeeExit | undefined, releaseDays: number): string | null {
    if (p.holdReleaseDate) return toDateString(p.holdReleaseDate as any);
    if (p.holdType === 'joining_security' && exit?.lastWorkingDay) {
      return addDaysIso(exit.lastWorkingDay, releaseDays);
    }
    return null;
  }

  private holdState(p: Payroll, releaseDate: string | null, today: string): SalaryHoldState {
    if (p.holdReleasedOn) return 'released';
    if (releaseDate) return releaseDate <= today ? 'due' : 'waiting';
    return p.holdType === 'joining_security' ? 'until_exit' : 'no_date';
  }

  private hasOpenHold(p: Payroll) {
    return p.status === 'hold' || (Number(p.heldAmount) > 0 && !p.holdReleasedOn);
  }

  private async syncProjectPayment(projectId: string) {
    if (!projectId) return;
    try {
      const projectRepository = this.expenseRepository.manager.getRepository(Project);
      const project = await projectRepository.findOne({ where: { id: projectId } });
      if (!project) return;

      const credits = await this.expenseRepository.find({
        where: {
          projectId,
          type: In(['credit', 'income']),
          status: In(['approved', 'paid', 'done'])
        }
      });

      let totalReceived = 0;
      for (const credit of credits) {
        totalReceived += Number(credit.amount || 0);
      }

      project.paymentReceived = parseFloat(totalReceived.toFixed(2));
      await projectRepository.save(project);
      console.log(`[FinanceService] Synced project ${project.projectName} paymentReceived to ${project.paymentReceived}`);
    } catch (err) {
      console.error(`[FinanceService] Failed to sync project payment for ID ${projectId}:`, err.message);
    }
  }

  /** The company's working weekdays in lower case (default Monday to Saturday). */
  private workingDayNames(workingDaysArr?: string[] | string): string[] {
    let list: any = workingDaysArr;
    if (typeof list === 'string') {
      try { list = JSON.parse(list); } catch (e) {}
    }
    return Array.isArray(list) && list.length > 0
      ? list.map((d: any) => String(d).toLowerCase())
      : ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
  }

  /**
   * How much of a working day a date is: 1 (full), 0.5 (half-day Saturday or
   * half holiday) or 0 (Sunday, a weekday the company does not work, a full
   * holiday, an off Saturday).
   */
  private workingDayWeight(
    isoDate: string,
    workingDaysList: string[],
    saturdayRule: string = 'second_saturday_half_day',
    holidays: Array<{ date: string; type: 'full' | 'half' }> = [],
  ): { weight: number; holiday: 'full' | 'half' | null; halfSaturday: boolean } {
    const [y, m, day] = isoDate.split('-').map(Number);
    const d = new Date(y, m - 1, day);
    const weekday = d.getDay(); // 0 = Sun, 6 = Sat
    const holiday = holidays.find((h) => h.date === isoDate);
    if (holiday) return { weight: holiday.type === 'half' ? 0.5 : 0, holiday: holiday.type === 'half' ? 'half' : 'full', halfSaturday: false };
    if (weekday === 0) return { weight: 0, holiday: null, halfSaturday: false };
    if (weekday === 6) {
      // A company that does not list Saturday never works Saturdays.
      if (!workingDaysList.includes('saturday')) return { weight: 0, holiday: null, halfSaturday: false };
      const occurrence = Math.ceil(day / 7);
      let policy: 'working' | 'half_day' | 'off';
      switch (saturdayRule) {
        case 'all_off': policy = 'off'; break;
        case 'all_half_day': policy = 'half_day'; break;
        case 'all_working': policy = 'working'; break;
        case 'second_saturday_off': policy = occurrence === 2 ? 'off' : 'working'; break;
        case 'second_fourth_saturday_off': policy = (occurrence === 2 || occurrence === 4) ? 'off' : 'working'; break;
        case 'second_fourth_saturday_half_day': policy = (occurrence === 2 || occurrence === 4) ? 'half_day' : 'working'; break;
        case 'second_saturday_half_day':
        default: policy = occurrence === 2 ? 'half_day' : 'working';
      }
      if (policy === 'working') return { weight: 1, holiday: null, halfSaturday: false };
      if (policy === 'half_day') return { weight: 0.5, holiday: null, halfSaturday: true };
      return { weight: 0, holiday: null, halfSaturday: false };
    }
    const dayName = d.toLocaleDateString('en-US', { weekday: 'long' }).toLowerCase();
    return { weight: workingDaysList.includes(dayName) ? 1 : 0, holiday: null, halfSaturday: false };
  }

  /**
   * Calculates the exact number of active working days in a specific month based on company settings.
   * `workingDays` is the exact figure (25.5 stays 25.5) used for the per-day rate;
   * `workingDaysSoFar` counts only days up to `uptoDay` (the month so far).
   */
  private getExactWorkingDaysInMonth(
    year: number,
    month: number,
    workingDaysArr?: string[],
    saturdayRule: string = 'second_saturday_half_day',
    holidays: Array<{ date: string; type: 'full' | 'half' }> = [],
    uptoDay?: number,
  ): { workingDays: number; workingDaysSoFar: number; holidaysCount: number; halfDaysCount: number } {
    const workingDaysList = this.workingDayNames(workingDaysArr);
    const daysInMonth = new Date(year, month, 0).getDate();
    const lastCounted = uptoDay ? Math.min(daysInMonth, Math.max(0, uptoDay)) : daysInMonth;
    let workingCount = 0;
    let soFar = 0;
    let holidaysCount = 0;
    let halfDaysCount = 0;

    for (let i = 1; i <= daysInMonth; i++) {
      const isoDate = `${year}-${String(month).padStart(2, '0')}-${String(i).padStart(2, '0')}`;
      const { weight, holiday, halfSaturday } = this.workingDayWeight(isoDate, workingDaysList, saturdayRule, holidays);
      if (holiday === 'full') holidaysCount++;
      if (holiday === 'half' || halfSaturday) halfDaysCount++;
      workingCount += weight;
      if (i <= lastCounted) soFar += weight;
    }

    return {
      workingDays: Math.max(1, workingCount),
      workingDaysSoFar: soFar,
      holidaysCount,
      halfDaysCount,
    };
  }

  /**
   * Cleans a currency string and converts to number
   */
  private parseSalary(salary: string | number): number {
    if (typeof salary === 'number') return salary;
    if (!salary) return 0;
    // Remove ₹, commas, and other non-numeric chars except decimal point
    const cleaned = String(salary).replace(/[^\d.]/g, '');
    return parseFloat(cleaned) || 0;
  }

  // Payroll
  /**
   * A payslip typed in by hand. Only known fields are taken; the company comes
   * from the employee (who must be in `companyId` unless a platform admin passes
   * `null`); net is worked out here; it starts as a draft (or a manual hold);
   * and a second payslip for the same employee and month is refused.
   */
  async createPayroll(data: any, companyId: string | null): Promise<Payroll> {
    const employeeId = String(data?.employeeId || '');
    const month = Number(data?.month);
    const year = Number(data?.year);
    if (!employeeId) throw new BadRequestException('employeeId is required');
    if (!Number.isInteger(month) || month < 1 || month > 12) throw new BadRequestException('A valid month (1-12) is required');
    if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new BadRequestException('A valid year is required');

    const employee = await this.employeeRepository.findOne({
      where: [{ id: employeeId }, { userId: employeeId }],
    });
    if (!employee) throw new NotFoundException('Employee not found');
    if (companyId !== null && (!companyId || employee.companyId !== companyId)) {
      throw new ForbiddenException('This employee belongs to another company.');
    }
    await this.assertNoPayslipFor(employee.id, month, year);

    const num = (v: any) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    const basicSalary = num(data.basicSalary);
    const allowances = num(data.allowances);
    const deductions = num(data.deductions);
    const overtime = num(data.overtime);
    const netSalary = Math.max(0, basicSalary + allowances + overtime - deductions);
    const onHold = data.status === 'hold';

    const payroll = this.payrollRepository.create({
      employeeId: employee.id,
      companyId: employee.companyId,
      month,
      year,
      basicSalary,
      allowances,
      deductions,
      overtime,
      netSalary,
      notes: typeof data.notes === 'string' ? data.notes : undefined,
      status: onHold ? 'hold' : 'draft',
      holdType: onHold ? 'manual' : null,
      heldAmount: onHold ? netSalary : 0,
    });
    return this.payrollRepository.save(payroll);
  }

  /** One payslip per employee per month. */
  private async assertNoPayslipFor(employeeId: string, month: number, year: number) {
    const existing = await this.payrollRepository.findOne({ where: { employeeId, month, year } });
    if (existing) {
      throw new BadRequestException('This employee already has a payslip for that month. Edit that one instead.');
    }
  }
  //   async generatePayroll(data: Partial<Payroll>): Promise<Payroll> {
  //   return this.payrollRepository.save(this.payrollRepository.create(data));
  // }

  // finance.service.ts
  async findAllPayroll(
    employeeId?: string,
    month?: number,
    year?: number,
    companyId?: string,
    opts?: { page?: number; limit?: number; finalizedOnly?: boolean; includeExited?: boolean },
  ): Promise<Payroll[]> {

    const query = this.payrollRepository.createQueryBuilder('payroll')
      .leftJoinAndSelect('payroll.employee', 'employee')
      .leftJoinAndSelect('employee.user', 'user')
      .leftJoinAndSelect('employee.company', 'company')
      .leftJoinAndSelect('employee.department', 'department')
      .leftJoinAndSelect('employee.designation', 'designation');

    if (companyId && companyId !== 'undefined') {
      query.andWhere(new Brackets(qb => {
        qb.where('payroll.companyId = :companyId', { companyId })
          .orWhere('employee.companyId = :companyId', { companyId });
      }));
    }

    // Company-wide lists show active employees only, unless exited people are
    // asked for. One person's history (employeeId given) is always returned,
    // so payslips of someone who left stay viewable on their profile.
    const singleEmployee = Boolean(employeeId && employeeId !== 'undefined');
    if (!singleEmployee && !opts?.includeExited) {
      query.andWhere('LOWER(COALESCE(employee.status, :defStatus)) = :activeStatus', {
        defStatus: 'active',
        activeStatus: 'active',
      });
    }
    query.andWhere('(employee.isDeleted IS FALSE OR employee.isDeleted IS NULL)');

    // 3. Employee Case: Filter by Employee (User ID or Profile ID)
    if (employeeId && employeeId !== 'undefined') {
      // Check if the ID is a UserID or EmployeeID
      const employee = await this.employeeRepository.findOne({
        where: [{ id: employeeId }, { userId: employeeId }]
      });

      const finalId = employee ? employee.id : employeeId;
      query.andWhere('payroll.employeeId = :employeeId', { employeeId: finalId });
    }

    // Employees only see finalized payslips (sent or paid), never drafts.
    if (opts?.finalizedOnly) {
      query.andWhere('payroll.status IN (:...finalStatuses)', {
        finalStatuses: ['sent', 'paid'],
      });
    }

    // 4. Month & Year Filters
    if (month) {
      query.andWhere('payroll.month = :month', { month: Number(month) });
    }
    if (year) {
      query.andWhere('payroll.year = :year', { year: Number(year) });
    }

    // 5. IMPORTANT: Duplicate records hatao
    // TypeORM ka getMany() QueryBuilder ke saath internally handles mapping, 
    // but hum explicitly order handle karenge
    query.orderBy('payroll.updatedAt', 'DESC')
      .addOrderBy('payroll.id', 'ASC'); // ID par order dene se duplicates identify karna easy hota hai

    const results = await query.getMany();

    // 6. Final Safety Net: DB duplicates hatane ke liye (Group by employeeId + month + year)
    const latestPayrollsMap = new Map();
    for (const item of results) {
      const key = `${item.employeeId}-${item.month}-${item.year}`;
      if (!latestPayrollsMap.has(key)) {
        latestPayrollsMap.set(key, item);
      } else {
        const existing = latestPayrollsMap.get(key);
        if (new Date(item.updatedAt) > new Date(existing.updatedAt)) {
          latestPayrollsMap.set(key, item);
        }
      }
    }
    const uniquePayrolls = Array.from(latestPayrollsMap.values());

    // 7. Calculate yearly leaves taken for each employee in the target year
    const queryYear = year || new Date().getFullYear();
    // Only the employees on this page (not every company's payslips).
    const pageEmployeeIds = Array.from(new Set(uniquePayrolls.map((p) => p.employeeId).filter(Boolean)));
    try {
      const yearlyLeaves = pageEmployeeIds.length
        ? await this.payrollRepository.createQueryBuilder('p')
            .select('p.employeeId', 'employeeId')
            .addSelect('SUM(p.paidLeaves)', 'totalPaidLeaves')
            .where('p.year = :year', { year: queryYear })
            .andWhere('p.employeeId IN (:...ids)', { ids: pageEmployeeIds })
            .groupBy('p.employeeId')
            .getRawMany()
        : [];

      const yearlyLeavesMap = new Map(
        yearlyLeaves.map(item => [item.employeeId, Number(item.totalPaidLeaves) || 0])
      );

      uniquePayrolls.forEach(p => {
        (p as any).yearlyLeavesTaken = yearlyLeavesMap.get(p.employeeId) || 0;
      });
    } catch (err) {
      console.error('[FinanceService] Failed to calculate yearly leaves:', err);
    }

    // Strip sensitive credential fields that ride along on the nested user
    // relation — these must never leave the server.
    const sanitized = uniquePayrolls.map((p) => {
      const u = (p as any).employee?.user;
      if (u) {
        delete u.password;
        delete u.resetPasswordOtp;
        delete u.resetPasswordOtpExpires;
      }
      return p;
    });

    // Optional in-memory pagination (after de-dup so page counts are stable).
    const page = Number(opts?.page);
    const limit = Number(opts?.limit);
    if (page > 0 && limit > 0) {
      const start = (page - 1) * limit;
      return sanitized.slice(start, start + limit);
    }

    return sanitized;
  }

  /**
   * Company checks for payroll actions. A platform admin passes `null` and may
   * act anywhere; everyone else only inside their own company.
   */
  async assertPayrollInCompany(payrollId: string, companyId: string | null): Promise<void> {
    if (companyId === null) return;
    const payroll = await this.payrollRepository.findOne({ where: { id: payrollId }, relations: ['employee'] });
    if (!payroll) throw new NotFoundException('Payroll not found');
    const owner = (payroll as any).companyId || payroll.employee?.companyId;
    if (!companyId || owner !== companyId) throw new ForbiddenException('This payroll belongs to another company.');
  }

  async assertAttendanceInCompany(attendanceId: string, companyId: string | null): Promise<void> {
    if (companyId === null) return;
    const attendance = await this.attendanceRepository.findOne({ where: { id: attendanceId } });
    if (!attendance) throw new NotFoundException('Attendance not found');
    const employee = attendance.employeeId
      ? await this.employeeRepository.findOne({ where: { id: attendance.employeeId } })
      : null;
    if (!companyId || employee?.companyId !== companyId) {
      throw new ForbiddenException('This attendance belongs to another company.');
    }
  }

  /** `employeeOrUserId` may be an employee id or that employee's login id, as the payroll list accepts both. */
  async assertEmployeeInCompany(employeeOrUserId: string, companyId: string | null): Promise<void> {
    if (companyId === null) return;
    const employee = await this.employeeRepository.findOne({
      where: [{ id: employeeOrUserId }, { userId: employeeOrUserId }],
    });
    if (!employee) throw new NotFoundException('Employee not found');
    if (!companyId || employee.companyId !== companyId) {
      throw new ForbiddenException('This employee belongs to another company.');
    }
  }

  /** Employer name for payroll email titles (never another company's). */
  private async companyLabel(companyId?: string | null): Promise<string> {
    if (!companyId) return 'Payroll';
    const company = await this.companyRepository.findOne({ where: { id: companyId }, select: ['id', 'name'] });
    return company?.name || 'Payroll';
  }

  async assertExpenseInCompany(expenseId: string, companyId: string | null): Promise<void> {
    if (companyId === null) return;
    const expense = await this.expenseRepository.findOne({ where: { id: expenseId } });
    if (!expense) throw new NotFoundException('Expense not found');
    if (!companyId || expense.companyId !== companyId) {
      throw new ForbiddenException('This entry belongs to another company.');
    }
  }

  /** True if the given payroll belongs to the employee behind this user id and is final. */
  async isPayrollOwnedBy(payrollId: string, userId: string): Promise<boolean> {
    const payroll = await this.payrollRepository.findOne({ where: { id: payrollId } });
    // Employees see their payslip only once it is final (sent or paid), never a draft
    if (!payroll || !['sent', 'paid'].includes(String(payroll.status || '').toLowerCase())) return false;
    const employee = await this.employeeRepository.findOne({ where: { id: payroll.employeeId } });
    return !!employee && employee.userId === userId;
  }

  async findEmployeeByUserId(userId: string) {
    return this.employeeRepository.findOne({
      where: { userId: userId }
    });
  }

  // --- Notifications Helper ---
  private async notifyFinanceActivity(companyId: string, title: string, message: string, type: 'both' | 'push', expenseData: any) {
    try {
      const company = await this.companyRepository.findOne({ where: { id: companyId } });
      const emails = new Set<string>();
      const userIds = new Set<string>();

      // 1. No fixed outside addresses: they received every company's salary
      // data. A company that wants extra copies adds them to its own
      // "payroll alert emails" setting (step 2).

      // 2. Custom Emails from company policy
      if (company && company.payrollAlertEmails) {
        const policyEmails = company.payrollAlertEmails.split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
        policyEmails.forEach(e => emails.add(e));
      }

      // 3. Resolve user IDs for these emails so they receive in-app & socket alerts
      if (emails.size > 0) {
        const policyUsers = await this.userRepository.createQueryBuilder('user')
          .where('LOWER(user.email) IN (:...emails)', { emails: Array.from(emails) })
          .getMany();
        policyUsers.forEach(u => userIds.add(u.id));
      }

      // Send Notification (Emails via SMTP + In-App Socket & Firestore)
      await this.notificationsService.send({
        title,
        message,
        type,
        recipientFilter: 'admin',
        recipientEmails: Array.from(emails),
        recipientIds: Array.from(userIds),
        companyId,
        metadata: {
          type: 'FINANCE_UPDATE',
          expenseId: expenseData?.id,
          amount: expenseData?.amount,
          title: expenseData?.title,
          entryType: expenseData?.entryType || 'Expense',
          action: expenseData?.action || 'created',
          currency: expenseData?.currency || 'INR',
          financeStatus: expenseData?.status,
          category: expenseData?.category,
          entryDate: expenseData?.date,
          date: expenseData?.date,
          month: expenseData?.month,
          year: expenseData?.year,
          employeeName: expenseData?.employeeName,
          financeType: expenseData?.financeType,
          description: expenseData?.description,
          click_action: '/finance',
        }
      });
    } catch (err) {
      console.error('[FinanceService] Failed to notify finance activity:', err.message);
    }
  }

  // Expenses
  async createExpense(data: Partial<Expense>, userId: string): Promise<Expense> {
    if (!data.companyId) {
      throw new Error('companyId is required');
    }

    if (!data.amount || isNaN(Number(data.amount))) {
      throw new Error('Valid amount is required');
    }

    try {
      const employee = await this.employeeRepository.findOne({
        where: { userId: userId }
      });

      if (employee) {
        data.employeeId = employee.id;
      }

      // No currency given: INR. An unknown one is refused (it has no rate).
      data.currency = this.knownCurrency(data.currency);

      if (data.amount !== undefined) {
        data.amount = parseFloat(Number(data.amount).toFixed(2));
      }

      // Never taken from the body: the row id, relations and payroll links
      const { id: _id, company: _c, employee: _e, reimbursedPayrollId: _r, createdAt: _ca, updatedAt: _ua, ...clean } = data as any;
      const newExpense = this.expenseRepository.create(clean as Partial<Expense>);
      const saved = await this.expenseRepository.save(newExpense);

      if (saved.projectId) {
        await this.syncProjectPayment(saved.projectId);
      }

      // Notify (Email + FCM)
      const isCredit = saved.type === 'credit' || saved.type === 'income';
      const typeStr = isCredit ? 'Credit (Inward)' : 'Debit (Outward)';
      const statusDisplay = saved.status === 'pending' ? 'Pending' : 'Done';

      const employeeName = employee ? `${employee.user?.firstName || ''} ${employee.user?.lastName || ''}`.trim() : undefined;

      this.notifyFinanceActivity(
        saved.companyId,
        `Financial Transaction Recorded: ${saved.title} [${saved.currency} ${saved.amount}]`,
        `A new ${typeStr.toLowerCase()} of ${saved.currency} ${saved.amount} (${saved.category}) has been recorded.`,
        'both',
        {
          id: saved.id,
          action: 'created',
          entryType: 'Expense',
          title: saved.title,
          amount: saved.amount,
          currency: saved.currency,
          financeType: saved.type,
          category: saved.category,
          status: saved.status,
          date: saved.date,
          description: saved.description,
          employeeName: employeeName
        }
      );

      return saved;
    } catch (error) {
      console.error('ERROR: Failed to save expense:', error);
      throw error;
    }
  }


  /**
   * One payroll run at a time per company and month: two runs together would
   * both add the month's loan instalments. A Postgres session lock is held on
   * its own connection while the run works (freed if the server stops).
   */
  async generateMonthlyPayroll(month: number, year: number, companyId: string, employeeId?: string) {
    const ds = this.payrollRepository.manager.connection;
    if (ds.options.type !== 'postgres') return this.runMonthlyPayroll(month, year, companyId, employeeId);
    const qr = ds.createQueryRunner();
    await qr.connect();
    const key = `payroll-run:${companyId}:${year}-${month}`;
    try {
      const [row] = await qr.query('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [key]);
      if (!row?.ok) {
        throw new ConflictException('Payroll for this month is already being generated. Try again in a minute.');
      }
      try {
        return await this.runMonthlyPayroll(month, year, companyId, employeeId);
      } finally {
        await qr.query('SELECT pg_advisory_unlock(hashtext($1))', [key]).catch(() => undefined);
      }
    } finally {
      await qr.release();
    }
  }

  private async runMonthlyPayroll(month: number, year: number, companyId: string, employeeId?: string) {
    // Active employees, plus people who left through the exit process: their
    // final month is still payable up to the last working day.
    const whereClause: any = {
      companyId,
      isDeleted: false,
      status: In(['active', 'Active', 'inactive', 'Inactive', 'terminated', 'Terminated']),
    };
    if (employeeId) {
      whereClause.id = employeeId;
    }
    const rawEmployees = await this.employeeRepository.find({
      where: whereClause,
      relations: ['company']
    });

    // Calculate the first and last day of the payroll month (e.g. 2026-10-01 .. 2026-10-31)
    const daysInMonth = new Date(year, month, 0).getDate();
    const firstDayOfMonthStr = `${year}-${String(month).padStart(2, '0')}-01`;
    const lastDayOfMonthStr = `${year}-${String(month).padStart(2, '0')}-${String(daysInMonth).padStart(2, '0')}`;

    // A month that has not started can't be paid. In the current month only
    // the days so far count as absent when nobody checked in (the rest of the
    // month is not "missing" yet).
    const todayStr = todayIst();
    if (firstDayOfMonthStr > todayStr) {
      throw new BadRequestException(`Payroll for ${month}/${year} can't be made before the month starts.`);
    }
    const isCurrentMonth = lastDayOfMonthStr >= todayStr;
    const uptoDay = isCurrentMonth ? Number(todayStr.slice(8, 10)) : undefined;

    const exitByEmployee = await this.decidedExitsByEmployee(rawEmployees.map((e) => e.id));

    const employees = rawEmployees.filter((emp) => {
      // New employees hired after this month must NOT be generated or listed!
      if (emp.hireDate && toDateString(emp.hireDate) > lastDayOfMonthStr) return false;
      // Nobody is paid for months that start after their last working day
      const lwd = exitByEmployee.get(emp.id)?.lastWorkingDay;
      if (lwd && lwd < firstDayOfMonthStr) return false;
      // Exited employees only when an exit record says when they left
      if (this.isExitedStatus(emp.status)) return Boolean(lwd);
      return true;
    });

    // Default payroll settings (overridden by per-company config when available)
    const defaultWorkingHours = 8;
    const defaultOvertimeRate = 100;
    const defaultFreeLeaves = 1;
    const defaultHalfPercent = 50;

    let totalBasic = 0;
    let totalNet = 0;
    let totalDeduction = 0;
    let payrolls: any[] = [];

    // Bulk prefetch, this month only: attendance dated in the month and leaves
    // that overlap it. (The JS month check below stays as a safety net.)
    const employeeIds = employees.map((e) => e.id);
    const [existingPayrolls, allAttendance, allLeaves, leaveTypes] = employeeIds.length
      ? await Promise.all([
          this.payrollRepository.find({ where: { employeeId: In(employeeIds), month, year } }),
          this.attendanceRepository.find({
            where: { employeeId: In(employeeIds), date: Between(firstDayOfMonthStr, lastDayOfMonthStr) as any },
          }),
          this.leaveRepository.find({
            where: {
              employeeId: In(employeeIds),
              startDate: LessThanOrEqual(lastDayOfMonthStr),
              endDate: MoreThanOrEqual(firstDayOfMonthStr),
            },
          }),
          this.leaveRepository.manager.getRepository(LeaveType).find({ where: [{ companyId }, { companyId: IsNull() }] as any }),
        ])
      : [[], [], [], []];
    // Leave types decide whether approved leave is paid. Old leaves without a
    // type id are matched by their type name or code ("sick", "earned" ...).
    const leaveTypeById = new Map(leaveTypes.map((t) => [t.id, t]));
    const leaveTypeByName = new Map<string, LeaveType>();
    // Shared types first, so the company's own types win on the same name
    const typesInOrder = [...leaveTypes].sort((a, b) => Number(Boolean(a.companyId)) - Number(Boolean(b.companyId)));
    for (const t of typesInOrder) {
      if (t.code) leaveTypeByName.set(String(t.code).trim().toLowerCase(), t);
      if (t.name) leaveTypeByName.set(String(t.name).trim().toLowerCase(), t);
    }
    /** true = paid type, false = unpaid / LOP type, null = unknown (old rule: uses the free CL). */
    const isPaidLeave = (lv: Leave): boolean | null => {
      const t = (lv.leaveTypeId && leaveTypeById.get(lv.leaveTypeId)) || leaveTypeByName.get(String(lv.type || '').trim().toLowerCase());
      if (t) return t.paid !== false;
      const name = String(lv.type || '').trim().toLowerCase();
      if (['unpaid', 'lop', 'lwp', 'loss of pay', 'leave without pay'].includes(name)) return false;
      return null;
    };
    const payrollByEmployee = new Map(existingPayrolls.map((p) => [p.employeeId, p]));
    // Draft payslips about to be recalculated give back their loan recoveries
    // and claim links first, so the month's figures below start clean.
    for (const p of existingPayrolls) {
      const keep = p.status === 'sent' || p.status === 'paid' || (!employeeId && p.status === 'hold');
      if (!keep) await this.payrollExtras.rollbackExtras(p.id);
    }
    const hrMonth = await this.payrollExtras.monthContext(companyId, month, year, employeeIds);
    const attendanceByEmployee = new Map<string, typeof allAttendance>();
    for (const att of allAttendance) {
      const list = attendanceByEmployee.get(att.employeeId);
      if (list) list.push(att);
      else attendanceByEmployee.set(att.employeeId, [att]);
    }
    const leavesByEmployee = new Map<string, typeof allLeaves>();
    for (const lv of allLeaves) {
      const list = leavesByEmployee.get(lv.employeeId);
      if (list) list.push(lv);
      else leavesByEmployee.set(lv.employeeId, [lv]);
    }

    for (const emp of employees) {
      const existing = payrollByEmployee.get(emp.id);
      let preservedStatus: string = 'draft';
      let preservedNotes: string | undefined = undefined;
      let preservedReopen: Pick<Payroll, 'reopenedAt' | 'reopenedBy' | 'reopenReason' | 'reopenedFromStatus'> | null = null;
      let preservedHold: Pick<Payroll, 'holdType' | 'heldAmount' | 'holdReleaseDate'> | null = null;
      if (existing) {
        if (!employeeId && (existing.status === 'sent' || existing.status === 'paid' || existing.status === 'hold')) {
          continue; // Skip in bulk run if already sent, paid, or on hold
        } else if (existing.status === 'sent' || existing.status === 'paid') {
          continue;
        } else {
          preservedStatus = existing.status;
          preservedNotes = existing.notes || undefined;
          if (existing.reopenedAt) {
            preservedReopen = {
              reopenedAt: existing.reopenedAt,
              reopenedBy: existing.reopenedBy,
              reopenReason: existing.reopenReason,
              reopenedFromStatus: existing.reopenedFromStatus,
            };
          }
          if (existing.status === 'hold' && !AUTO_HOLD_TYPES.includes(existing.holdType as string)) {
            // A hold an admin placed survives recalculation
            preservedHold = {
              holdType: existing.holdType || 'manual',
              heldAmount: existing.heldAmount,
              holdReleaseDate: existing.holdReleaseDate,
            };
          } else if (existing.status === 'hold') {
            // Policy holds are recomputed below (e.g. the exit was withdrawn)
            preservedStatus = 'draft';
          }
          // Recalculate draft/hold so updated attendance applies
          await this.payrollRepository.remove(existing);
        }
      }

      // Attendance for this employee (month filter applied in the loop below)
      const attendance = attendanceByEmployee.get(emp.id) ?? [];

      let presentDays = 0;
      let halfDays = 0;
      let leaveDays = 0;
      let absentDays = 0;
      let lateDays = 0;
      let lateDeductionDays = 0;
      let totalDailyOvertime = 0;
      let totalDailyUndertime = 0;

      for (const att of attendance) {
        const attDate = new Date(att.date);
        if (attDate.getMonth() + 1 !== month || attDate.getFullYear() !== year)
          continue;

        let hoursWorked = 0;
        if (att.checkInTime && att.checkOutTime) {
          const inStr = String(att.checkInTime).includes('T') ? String(att.checkInTime) : `1970-01-01T${att.checkInTime}Z`;
          const outStr = String(att.checkOutTime).includes('T') ? String(att.checkOutTime) : `1970-01-01T${att.checkOutTime}Z`;
          const inTime = new Date(inStr);
          const outTime = new Date(outStr);
          hoursWorked = (outTime.getTime() - inTime.getTime()) / (1000 * 60 * 60);
          if (hoursWorked > 6) {
            hoursWorked -= 1;
          }
        }

        const attDateStr = toDateString(att.date);
        // If employee punched in on a past day but never punched out, penalize as a Half Day UNLESS waived by admin
        const isMissingCheckout = Boolean(att.checkInTime && !att.checkOutTime && attDateStr < todayStr && !att.lateDeductionWaived);

        if (isMissingCheckout) {
          halfDays++;
        } else if (['present', 'late', 'early_checkin', 'early_departure', 'wfh'].includes(att.status)) {
          presentDays++;

          if (att.status === 'late') {
            lateDays++;
            const isLateDeductionEnabled = emp.company?.enableLateDeduction !== false;
            if (isLateDeductionEnabled && !att.lateDeductionWaived) {
              lateDeductionDays++;
            }
          }

          // Calculate overtime and undertime only for present-type days
          if (hoursWorked > defaultWorkingHours) {
            totalDailyOvertime += (hoursWorked - defaultWorkingHours);
          } else if (hoursWorked < defaultWorkingHours) {
            totalDailyUndertime += (defaultWorkingHours - hoursWorked);
          }
        }
        if (att.status === 'half-day' && !isMissingCheckout) {
          if (att.lateDeductionWaived) {
            presentDays++;
          } else {
            halfDays++;
          }
        }
        if (att.status === 'leave') leaveDays++;
        if (att.status === 'absent') absentDays++;
      }

      let overtimeHours = Math.max(0, totalDailyOvertime - totalDailyUndertime);
      // Company setting: pay only overtime that a manager / HR approved
      if (hrMonth.settings.overtimeRequiresApproval) {
        overtimeHours = hrMonth.overtimeHours.get(emp.id) ?? 0;
      }

      const basicSalary = Number(this.parseSalary(emp.salary)) || 0;

      // Calculate Exact Working Days for Per Day calculation
      const workingDaysArr = emp.company?.workingDays;
      const saturdayRule = emp.company?.saturdayRule || 'second_saturday_half_day';
      const holidaysList: Array<{ date: string; type: 'full' | 'half' }> = Array.isArray(emp.company?.holidays) ? emp.company.holidays : [];
      const { workingDays: exactWorkingDaysInMonth, workingDaysSoFar, holidaysCount, halfDaysCount } =
        this.getExactWorkingDaysInMonth(year, month, workingDaysArr, saturdayRule, holidaysList, uptoDay);
      const workingDayNames = this.workingDayNames(workingDaysArr);

      // Calculate missing working days (unattended/unlogged days) as absent days.
      // Current month: only the working days up to today.
      const missingDays = Math.max(0, Math.floor(workingDaysSoFar) - (presentDays + halfDays + leaveDays + absentDays));
      absentDays += missingDays;

      const perDay = exactWorkingDaysInMonth > 0 ? (basicSalary / exactWorkingDaysInMonth) : 0;

      // Identify rejected leaves and check if employee was absent on those days
      const empLeaves = leavesByEmployee.get(emp.id) ?? [];
      const rejectedLeaves = empLeaves.filter((lv) => (lv.status || '').toUpperCase() === 'REJECTED');

      const rejectedAbsentDates = new Set<string>();
      let rejectedLeaveDeductionDays = 0;

      for (const rLv of rejectedLeaves) {
        if (!rLv.startDate || !rLv.endDate) continue;
        const startStr = toDateString(rLv.startDate);
        const endStr = toDateString(rLv.endDate);
        // Default 2 days' pay per day of unapproved absence; a deliberate 0 stays 0
        const setDays = rLv.deductDays === null || rLv.deductDays === undefined || (rLv.deductDays as any) === '' ? NaN : Number(rLv.deductDays);
        const deductPerDay = Number.isFinite(setDays) && setDays >= 0 ? setDays : 2;

        const cur = new Date(`${startStr}T00:00:00`);
        const end = new Date(`${endStr}T00:00:00`);

        while (cur <= end) {
          const dateStr = toDateString(cur);
          const [dY, dM] = dateStr.split('-').map(Number);
          // Sundays, holidays and off days inside the leave dates carry no penalty
          const worksThatDay = this.workingDayWeight(dateStr, workingDayNames, saturdayRule, holidaysList).weight > 0;
          if (dM === month && dY === year && worksThatDay) {
            const dayAtt = attendance.find((a) => toDateString(a.date) === dateStr);
            const isAttended = dayAtt && ['present', 'late', 'early_checkin', 'early_departure', 'wfh'].includes(dayAtt.status);
            if (!isAttended) {
              if (!rejectedAbsentDates.has(dateStr)) {
                rejectedAbsentDates.add(dateStr);
                rejectedLeaveDeductionDays += deductPerDay;
              }
            }
          }
          cur.setDate(cur.getDate() + 1);
        }
      }

      // Approved leave of a paid type (sick, earned ...) is paid, not loss of
      // pay. Counted on the days the leave put in attendance as "leave".
      let paidLeaveDays = 0;
      const approvedLeaves = empLeaves.filter((lv) => (lv.status || '').toUpperCase() === 'APPROVED' && isPaidLeave(lv) === true);
      if (approvedLeaves.length) {
        for (const att of attendance) {
          if (att.status !== 'leave') continue;
          const dateStr = toDateString(att.date);
          if (!dateStr.startsWith(`${year}-${String(month).padStart(2, '0')}`)) continue;
          if (rejectedAbsentDates.has(dateStr)) continue;
          const lv = approvedLeaves.find((l) => toDateString(l.startDate) <= dateStr && toDateString(l.endDate) >= dateStr);
          if (lv) paidLeaveDays += lv.halfDay ? 0.5 : 1;
        }
      }

      // Use company-configured half-day pay percent if available, else default to 50%
      const halfPercent = Number(emp.company?.halfDayPayPercent) || defaultHalfPercent;
      const casualLeavesPerYear = Number(emp.company?.casualLeavesPerYear) || 12;
      const freeLeaves = (presentDays === 0 && halfDays === 0) ? 0 : (casualLeavesPerYear / 12);

      // Leaves deduction logic:
      // Rejected absent days carry the 2-day penalty and cannot consume Free CL.
      // Paid leave days are paid in full and do not use the free CL either.
      const totalMissedDays = leaveDays + absentDays;
      const normalMissedDays = Math.max(0, totalMissedDays - rejectedAbsentDates.size - paidLeaveDays);
      const unpaidNormalMissedDays = Math.max(0, normalMissedDays - freeLeaves);
      const normalLeaveDeduction = Number(unpaidNormalMissedDays * perDay) || 0;
      const rejectedLeaveDeductionAmount = Number(rejectedLeaveDeductionDays * perDay) || 0;
      const leaveDeduction = normalLeaveDeduction + rejectedLeaveDeductionAmount;
      const unpaidMissedDays = unpaidNormalMissedDays + rejectedLeaveDeductionDays;

      // Half-day deduction: regular half-days + late arrivals (if late deduction not waived by admin)
      const regularHalfDeduction = Number(halfDays * (perDay * (halfPercent / 100))) || 0;
      const lateDeductionAmount = Number(lateDeductionDays * (perDay * (halfPercent / 100))) || 0;
      const totalHalfDeduction = regularHalfDeduction + lateDeductionAmount;

      // Fetch dynamic overtime configs
      const overtimePolicy = emp.company?.overtimePolicy || 'fixed';
      let dynamicOvertimeRate = 0;

      if (overtimePolicy === 'fixed') {
        dynamicOvertimeRate = Number(emp.company?.overtimeRatePerHour) || 0;
      } else {
        // Variable Overtime Rate: (Monthly Salary / Total Working Days) / Working Hours Per Day
        const perHour = defaultWorkingHours > 0 ? (perDay / defaultWorkingHours) : 0;
        const percentage = Number(emp.company?.overtimeMultiplier) || 100.0;
        dynamicOvertimeRate = Number(perHour * (percentage / 100.0)) || 0;
      }

      // Overtime pay
      const overtimePay = Number(overtimeHours * dynamicOvertimeRate) || 0;

      // Allowance
      let allowanceAmount = Number(emp.company?.allowanceAmount) || 0;

      // Final net salary calculation
      let baseAfterDeduction = basicSalary - leaveDeduction - totalHalfDeduction;
      if (baseAfterDeduction <= 0) {
        baseAfterDeduction = 0;
        allowanceAmount = 0; // No allowance if completely absent
      }

      // PF / ESI / PT / TDS on what was earned, loan instalments, claim refunds
      const earnedRatio = basicSalary > 0 ? baseAfterDeduction / basicSalary : 0;
      const extras = this.payrollExtras.computeExtras(hrMonth, emp, {
        gross: basicSalary,
        earnedRatio,
        allowance: allowanceAmount,
        overtime: overtimePay,
      });
      const grossPay = Number(baseAfterDeduction + overtimePay + allowanceAmount) || 0;
      const netSalary = Math.max(0, grossPay - extras.totalDeductions + extras.reimbursement);

      totalBasic += basicSalary;
      totalNet += netSalary;
      totalDeduction += leaveDeduction + totalHalfDeduction + extras.totalDeductions;

      // Save payroll record as a draft
      const payroll = this.payrollRepository.create({
        employeeId: emp.id,
        companyId: emp.companyId,
        basicSalary: Math.round(basicSalary),
        allowances: Math.round(allowanceAmount),
        deductions: Math.round(leaveDeduction + totalHalfDeduction + extras.totalDeductions),
        pfEmployee: extras.pfEmployee,
        pfEmployer: extras.pfEmployer,
        esiEmployee: extras.esiEmployee,
        esiEmployer: extras.esiEmployer,
        professionalTax: extras.professionalTax,
        tds: extras.tds,
        loanRecovery: extras.loanRecovery,
        reimbursement: extras.reimbursement,
        statutory: extras.statutory,
        leaveDeduction: Math.round(leaveDeduction),
        halfDeduction: Math.round(totalHalfDeduction),
        lateCount: lateDays,
        lateDeductionCount: lateDeductionDays,
        lateDeductionAmount: Math.round(lateDeductionAmount),
        rejectedLeaveDeductionDays,
        rejectedLeaveDeductionAmount: Math.round(rejectedLeaveDeductionAmount),
        overtime: Math.round(overtimePay),
        netSalary: Math.round(netSalary),
        month,
        year,
        totalWorkingDays: Math.round(exactWorkingDaysInMonth), // shown rounded; the rate above uses the exact figure
        workDays: presentDays + halfDays,
        holidaysCount,
        halfDaysCount,
        paidLeaves: paidLeaveDays + Math.min(normalMissedDays, freeLeaves),
        unpaidLeaves: unpaidMissedDays,
        workingHoursPerDay: Math.round(defaultWorkingHours),
        overtimeRate: Math.round(dynamicOvertimeRate),
        freeLeaves: Math.round(freeLeaves),
        halfDayPercent: Math.round(halfPercent),
        status: preservedStatus || 'draft',
        notes: preservedNotes || undefined,
        ...(preservedReopen || {}),
      });

      const roundedNet = Math.round(netSalary);
      const hold =
        preservedHold ??
        this.policyHold(emp, exitByEmployee.get(emp.id), month, year, roundedNet, perDay);
      if (hold) {
        payroll.holdType = hold.holdType;
        // A manual hold is always the full payslip; keep it in step with the new net
        payroll.heldAmount = hold.holdType === 'manual' ? roundedNet : hold.heldAmount;
        payroll.holdReleaseDate = hold.holdReleaseDate;
        // Full holds block the whole payslip; joining security is a part hold
        if (hold.holdType !== 'joining_security') payroll.status = 'hold';
      }

      await this.payrollRepository.save(payroll);
      await this.payrollExtras.commitExtras(payroll, extras);

      payrolls.push({
        employeeId: emp.id,
        basicSalary,
        leaveDeduction,
        halfDeduction: totalHalfDeduction,
        overtimePay,
        netSalary,
      });
    }

    // Summary at month end
    const summary = {
      month,
      year,
      totalBasic,
      totalNet,
      totalDeduction,
      employeeCount: payrolls.length,
    };

    return { message: 'Monthly Payroll Generated ', summary, payrolls };
  }


  async generatePayroll(payload: { attendanceId: string; month: number; year: number }) {
    const { attendanceId, month, year } = payload;

    const attendance = await this.attendanceRepository.findOne({
      where: { id: attendanceId },
    });
    if (!attendance) throw new Error('Attendance not found');
    if (!attendance.employeeId) throw new Error('Attendance has no employeeId');

    const emp = await this.employeeRepository.findOne({
      where: { id: attendance.employeeId },
      relations: ['company'],
    });
    if (!emp) throw new Error('Employee not found');

    // Delegate to robust monthly bulk generator for accurate monthly aggregation
    const result = await this.generateMonthlyPayroll(month, year, emp.companyId, emp.id);

    if (result.payrolls && result.payrolls.length > 0) {
      return { message: 'Payroll Generated', payroll: result.payrolls[0] };
    }

    return { message: 'Payroll generation skipped or failed', payroll: null };
  }

  async finalizeAndSendPayroll(payrollId: string, payslipHtml: string, emailBodyHtml: string) {
    const payroll = await this.payrollRepository.findOne({
      where: { id: payrollId },
      relations: ['employee', 'employee.user', 'employee.company'],
    });

    if (!payroll) throw new NotFoundException('Payroll not found');

    await this.assertCanSendTo(payroll.employee);
    if (payroll.status === 'hold') {
      throw new BadRequestException('This salary is ON HOLD. Release the hold before sending the payslip.');
    }
    const companyLabel = await this.companyLabel(payroll.companyId);
    if (payroll.status === 'paid') {
      throw new BadRequestException('This salary is already PAID. Use "Send email" to send a copy of the payslip.');
    }

    // Ensure all placeholders ([Employee Name], [Payslip ID], [Month Year], etc.) are dynamically interpolated
    payslipHtml = this.interpolatePayrollHtml(payslipHtml, payroll);
    emailBodyHtml = this.interpolatePayrollHtml(emailBodyHtml, payroll);

    // The HTML is for display only. Money always comes from the payroll record
    // (change it with "Edit"), so the amount boxes are reset to the record.
    payslipHtml = this.applyRecordAmountsToHtml(payslipHtml, payroll);
    payroll.customPayslipHtml = payslipHtml;
    payroll.customEmailBodyHtml = emailBodyHtml;

    // Save early to ensure PDFKit fallback reads the updated numeric values if Puppeteer fails
    await this.payrollRepository.save(payroll);

    const emp = payroll.employee;
    const user = emp?.user;

    let pdfBuffer: Buffer;
    let fallbackReason: string | null = null;
    try {
      // Generate PDF using Puppeteer (Fetch chromium pack on Vercel)
      const executablePath = await chromium.executablePath(
        process.env.NODE_ENV === 'production'
          ? 'https://github.com/Sparticuz/chromium/releases/download/v123.0.1/chromium-v123.0.1-pack.tar'
          : undefined
      );

      const puppeteer = await import('puppeteer-core');
      const browser = await puppeteer.launch({
        args: chromium.args,
        defaultViewport: chromium.defaultViewport,
        executablePath: executablePath || '/usr/bin/google-chrome', // fallback for local dev
        headless: chromium.headless === false ? false : true,
      });

      const page = await browser.newPage();
      // The payslip HTML is typed by an admin: let it load only public https
      // images, fonts and styles, so it can't make the server call internal
      // addresses (cloud metadata, localhost, the private network).
      await page.setRequestInterception(true);
      page.on('request', (req) => {
        if (isSafePdfAsset(req.url(), req.resourceType())) req.continue();
        else req.abort();
      });
      await page.setContent(payslipHtml, { waitUntil: 'networkidle0', timeout: 20000 });
      pdfBuffer = await page.pdf({
        format: 'A4',
        printBackground: true,
        margin: { top: '50px', bottom: '30px', left: '20px', right: '20px' }
      });
      await browser.close();
    } catch (error) {
      fallbackReason = error.message || 'Unknown memory/timeout limit in Vercel';
      console.warn('[FinanceService] Puppeteer failed in Vercel. Falling back to PDFKit:', fallbackReason);
      pdfBuffer = await this.generatePayrollSlip(payrollId);
    }

    // Collect additional emails
    const additionalEmails: string[] = [];

    try {
      const admins = await this.userRepository.createQueryBuilder('user')
        .leftJoinAndSelect('user.roles', 'role')
        .leftJoin('role.company', 'roleCompany')
        .where('user.companyId = :companyId', { companyId: payroll.companyId })
        // Admin by name, or a role of this company with the "Admin role" tick.
        .andWhere('(LOWER(role.name) IN (:...roleNames) OR (role.isAdmin = true AND roleCompany.id = :companyId))', { roleNames: ['admin', 'super admin', 'superadmin'] })
        .getMany();

      admins.forEach(admin => {
        if (admin.email) additionalEmails.push(admin.email);
      });
    } catch (err) {
      console.error('[FinanceService] Failed to fetch admins for payroll sending', err);
    }

    try {
      const company = await this.companyRepository.findOne({ where: { id: payroll.companyId } });
      if (company && company.payrollAlertEmails) {
        const policyEmails = company.payrollAlertEmails.split(',').map(e => e.trim()).filter(Boolean);
        additionalEmails.push(...policyEmails);
      }
    } catch (err) {
      console.error('[FinanceService] Failed to fetch company policy emails for payroll sending', err);
    }

    const uniqueAdditionalEmails = [...new Set(additionalEmails)];

    const recipientUserIds = [emp.userId];
    if (uniqueAdditionalEmails.length > 0) {
      try {
        const extraUsers = await this.userRepository.find({
          where: { email: In(uniqueAdditionalEmails) },
          select: ['id'],
        });
        extraUsers.forEach(u => {
          if (u.id && !recipientUserIds.includes(u.id)) {
            recipientUserIds.push(u.id);
          }
        });
      } catch (err) {
        console.error('[FinanceService] Failed to fetch user IDs for FCM fallback', err);
      }
    }

    // Send email to Employee
    const empName = user?.firstName ? `${user.firstName} ${user.lastName || ''}`.trim() : 'Employee';

    if (user && user.email) {
      const notifResult = await this.notificationsService.send({
        title: `${companyLabel}: Salary Slip Generated`,
        message: 'Please find attached your salary slip.',
        type: 'both',
        recipientFilter: 'employees',
        recipientIds: [emp.userId],
        recipientEmails: [],
        companyId: payroll.companyId,
        attachments: [
          {
            filename: `${empName.replace(/ /g, '_')}_Salary_slip_${payroll.month}-${payroll.year}.pdf`,
            content: Buffer.from(pdfBuffer),
            contentType: 'application/pdf',
          }
        ],
        metadata: {
          type: 'PAYROLL_FINALIZED',
          month: payroll.month,
          year: payroll.year,
          netSalary: payroll.netSalary,
          useCustomHtml: true, // Use the provided HTML instead of default layout
          customHtml: emailBodyHtml,
        }
      });

      // If email failed to send to employee, throw error.
      if (notifResult && notifResult.successCount === 0 && notifResult.failureCount > 0) {
        throw new Error(`Failed to send email to employee. Please check your email configuration.`);
      }
    } else {
      throw new Error("Employee does not have a valid email address attached.");
    }

    // Send separate email to Admins / Additional Emails
    const extraIds = recipientUserIds.filter(id => id !== emp.userId);
    if (extraIds.length > 0 || uniqueAdditionalEmails.length > 0) {
      await this.notificationsService.send({
        title: `${companyLabel}: Salary Slip for ${empName}`,
        message: `The salary slip for ${empName} (${payroll.month}/${payroll.year}) has been generated. Please find it attached.`,
        type: 'both',
        // 'custom': only these ids and addresses, never the whole company.
        recipientFilter: 'custom',
        recipientIds: extraIds,
        recipientEmails: uniqueAdditionalEmails,
        companyId: payroll.companyId,
        attachments: [
          {
            filename: `${empName.replace(/ /g, '_')}_Salary_slip_${payroll.month}-${payroll.year}.pdf`,
            content: Buffer.from(pdfBuffer),
            contentType: 'application/pdf',
          }
        ],
        metadata: {
          type: 'PAYROLL_FINALIZED_ADMIN',
          month: payroll.month,
          year: payroll.year,
          netSalary: payroll.netSalary,
          useCustomHtml: true,
          customHtml: emailBodyHtml,
        }
      });
    }

    payroll.status = 'sent';
    const saved = await this.payrollRepository.save(payroll);

    // Trigger Finance Notification (Appears in Finance Dashboard)
    const statusDisplay = saved.financeStatus === 'pending' ? 'Requested' : 'Approved';
    const netSalary = saved.netSalary || 0;

    this.notifyFinanceActivity(
      saved.companyId,
      `Financial Entry ${statusDisplay}: Payroll — ${empName}`,
      `A new payroll entry for ${empName} (${saved.month}/${saved.year}) has been added to the finance dashboard. Amount is INR ${netSalary}.`,
      'both',
      {
        id: saved.id,
        entryType: 'Payroll',
        title: `Payroll for ${empName}`,
        amount: netSalary,
        currency: 'INR',
        month: saved.month,
        year: saved.year,
        status: saved.financeStatus,
        description: saved.notes,
        employeeName: empName
      }
    );

    return {
      payroll: saved,
      fallbackUsed: !!fallbackReason,
      fallbackReason
    };
  }

  async generatePayrollSingle(attendanceId: string) {
    const attendance = await this.attendanceRepository.findOne({
      where: { id: attendanceId },
      relations: ['employee']
    });

    if (!attendance) throw new Error('Attendance not found');
    if (!attendance.employee) throw new Error('Employee not found for this attendance');

    const companyId = attendance.employee.companyId;
    const basicSalary = this.parseSalary(attendance.employee.salary) || 0;

    console.log(`[FinanceService] Generating single payroll for employee ${attendance.employeeId}. Basic Salary: ${basicSalary}`);

    const month = new Date().getMonth() + 1;
    const year = new Date().getFullYear();
    await this.assertNoPayslipFor(attendance.employeeId, month, year);

    return this.payrollRepository.save({
      employeeId: attendance.employeeId,
      companyId: companyId,
      basicSalary: basicSalary,
      netSalary: basicSalary, // Simplified for single generation
      month,
      year,
      status: 'unpaid'
    });
  }

  async generatePayrollSlip(payrollId: string): Promise<Buffer> {
    const payroll = await this.payrollRepository.findOne({
      where: { id: payrollId },
      relations: ['employee', 'employee.user', 'employee.company', 'employee.department', 'employee.designation'],
    });

    if (!payroll) throw new Error('Payroll not found');

    const emp = payroll.employee;
    const user = emp?.user;
    const dbBasicSalary = Number(payroll.basicSalary || 0);
    const dbDeductions = Number(payroll.deductions || 0);
    const dbAllowances = Number(payroll.allowances || 0);
    const dbNetSalary = Number(payroll.netSalary || 0);

    const doc = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks: any[] = [];
    doc.on('data', (chunk) => chunks.push(chunk));

    const extractVal = (id: string, fallback: any) => {
      if (!payroll.customPayslipHtml) return fallback;
      let val = fallback;
      const regex1 = new RegExp(`<input[^>]*id\\s*=\\s*["']${id}["'][^>]*value\\s*=\\s*["']([^"']*)["']`, 'i');
      const match1 = payroll.customPayslipHtml.match(regex1);
      if (match1) val = match1[1];
      else {
        const regex2 = new RegExp(`<input[^>]*value\\s*=\\s*["']([^"']*)["'][^>]*id\\s*=\\s*["']${id}["']`, 'i');
        const match2 = payroll.customPayslipHtml.match(regex2);
        if (match2) val = match2[1];
        else {
          const regex3 = new RegExp(`<textarea[^>]*id\\s*=\\s*["']${id}["'][^>]*>([\\s\\S]*?)</textarea>`, 'i');
          const match3 = payroll.customPayslipHtml.match(regex3);
          if (match3) val = match3[1];
        }
      }

      if (typeof val === 'string') {
        // Decode basic HTML entities
        return val
          .replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'")
          .replace(/&#x27;/g, "'");
      }
      return val;
    };

    const payMonth = extractVal('payMonth', `${new Date(0, payroll.month - 1).toLocaleString('default', { month: 'long' })} -- ${payroll.year}`);
    const empName = extractVal('empName', user ? `${user.firstName} ${user.lastName}` : 'N/A');
    const empId = extractVal('empId', emp?.employeeCode || 'N/A');
    const designation = extractVal('designation', emp?.designation?.name || 'N/A');
    const department = extractVal('department', emp?.department?.name || 'N/A');
    const payPeriod = extractVal('payPeriod', 'N/A');

    const totalWorkingDays = extractVal('totalWorkingDays', '0');
    const leavesTaken = extractVal('leavesTaken', '0');
    const actualDaysWorked = extractVal('actualDaysWorked', '0');
    const availableCL = extractVal('availableCL', '-');
    // Money always from the payroll record, never from the edited HTML
    const money = (n: any) => (Number(n) ? String(Math.round(Number(n))) : '-');
    const grossSalary = Math.round(dbBasicSalary);
    const allowances = Math.round(dbAllowances);
    const overtime = Math.round(Number(payroll.overtime || 0));
    const deductions = Math.round(dbDeductions);
    const netPayable = Math.round(dbNetSalary);

    const lwp = Math.round(Number(payroll.leaveDeduction || 0));
    const pf = money(payroll.pfEmployee);
    const profTax = money(payroll.professionalTax);
    const remark = extractVal('remark', '-');

    // Layout
    let currentY = 40;

    // The payslip carries the employer's own name, logo and contact details
    const company = payroll.companyId
      ? await this.companyRepository.findOne({ where: { id: payroll.companyId } })
      : null;
    const isWebImage = (url?: string | null) => typeof url === 'string' && /^https:\/\//i.test(url);

    if (isWebImage(company?.logo)) {
      try {
        const logoResponse = await axios.get(company!.logo, { responseType: 'arraybuffer', timeout: 10000 });
        doc.image(logoResponse.data, 40, currentY, { height: 60 });
      } catch (e) {
        console.error('Failed to load logo for PDF:', e.message);
      }
    }

    doc.fillColor('#000').fontSize(11).font('Helvetica-Bold');
    if (company?.email) doc.text(`Email: ${company.email}`, 300, currentY + 10, { width: 255, align: 'right' });
    if (company?.phone) doc.text(`Phone: ${company.phone}`, 300, currentY + 25, { width: 255, align: 'right' });

    currentY += 80;

    doc.fillColor('#1155cc').fontSize(16).font('Helvetica-Bold')
      .text(String(company?.name || '').toUpperCase(), 40, currentY, { align: 'center', width: 515 });

    currentY += 30;

    // Helper for table drawing
    const leftX = 40;
    const midX = 280;
    const rightX = 555;

    const drawRow = (y, leftText, rightText, isHeader = false, isSection = false) => {
      let height = isSection ? 25 : 22;

      // Special handling for Remark to allow multi-line wrapping
      if (leftText === 'Remark:') {
        doc.fontSize(11).font('Helvetica');
        const textHeight = doc.heightOfString(String(rightText), { width: rightX - midX - 16 });
        height = Math.max(22, textHeight + 10);
      }

      doc.rect(leftX, y, midX - leftX, height).stroke();
      doc.rect(midX, y, rightX - midX, height).stroke();

      if (isSection) {
        doc.rect(leftX, y, rightX - leftX, height).fill('#d9e2f3');
        doc.rect(leftX, y, rightX - leftX, height).stroke();
      }

      doc.fillColor('#000').fontSize(11).font(isHeader || isSection ? 'Helvetica-Bold' : 'Helvetica');
      let textY = y + (height - 11) / 2;

      // If remark height is expanded, start text near the top rather than middle
      if (leftText === 'Remark:' && height > 22) {
        textY = y + 5;
      }

      if (isSection) {
        doc.text(leftText, leftX, textY, { width: midX - leftX, align: 'center' });
        doc.text(rightText, midX, textY, { width: rightX - midX, align: 'center' });
      } else {
        doc.text(leftText, leftX + 8, leftText === 'Remark:' && height > 22 ? y + 5 : textY);
        if (leftText === 'Remark:') {
          doc.text(String(rightText), midX + 8, textY, { width: rightX - midX - 16 });
        } else if (leftText === 'Employee Name' || leftText === 'Employee ID' || leftText === 'Designation' || leftText === 'Department' || leftText === 'Pay Period') {
          doc.text(String(rightText), midX + 8, textY);
        } else {
          doc.text(String(rightText), midX, textY, { width: rightX - midX - 8, align: 'right' });
        }
      }
      return y + height;
    };

    // Title Row
    const standardPayslipId = this.generateStandardPayslipId(payroll);

    doc.rect(leftX, currentY, rightX - leftX, 40).stroke();
    doc.fillColor('#000').fontSize(14).font('Helvetica-Bold').text('Salary Slip', leftX, currentY + 8, { width: rightX - leftX, align: 'center' });
    doc.fontSize(10).font('Helvetica').text('For month: ', leftX + 10, currentY + 25);
    doc.font('Helvetica-Bold').text(payMonth, leftX + 68, currentY + 25);
    doc.font('Helvetica').text('Payslip ID: ', rightX - 245, currentY + 25);
    doc.font('Helvetica-Bold').text(standardPayslipId, rightX - 190, currentY + 25);
    currentY += 40;

    // Employee Details Section
    currentY = drawRow(currentY, 'Employee Details', 'Details', false, true);
    currentY = drawRow(currentY, 'Payslip Number / ID', standardPayslipId);
    currentY = drawRow(currentY, 'Employee Name', empName);
    currentY = drawRow(currentY, 'Employee ID', empId);
    currentY = drawRow(currentY, 'Designation', designation);
    currentY = drawRow(currentY, 'Department', department);
    currentY = drawRow(currentY, 'Pay Period', payPeriod);

    // Salary Components
    currentY = drawRow(currentY, 'Salary Components', 'Amount (INR)', false, true);
    currentY = drawRow(currentY, 'Total Working Days', totalWorkingDays);
    currentY = drawRow(currentY, 'Leaves Taken', leavesTaken);
    currentY = drawRow(currentY, 'Actual Days Worked', actualDaysWorked);
    currentY = drawRow(currentY, 'Available CL', availableCL);
    currentY = drawRow(currentY, 'Gross Salary', grossSalary);
    currentY = drawRow(currentY, 'Allowances', allowances);
    currentY = drawRow(currentY, 'Overtime', overtime);
    currentY = drawRow(currentY, 'Deductions', deductions);
    currentY = drawRow(currentY, 'Net Payable Salary', netPayable);
    // Part hold (joining security): show what is kept back and what is paid now
    const partHeld = payroll.holdType === 'joining_security' ? Number(payroll.heldAmount) || 0 : 0;
    if (partHeld > 0) {
      currentY = drawRow(
        currentY,
        payroll.holdReleasedOn ? 'Security Held (released)' : 'Security Held (paid after exit)',
        Math.round(partHeld),
      );
      if (!payroll.holdReleasedOn) {
        currentY = drawRow(currentY, 'Paid This Month', Math.max(0, Math.round(dbNetSalary - partHeld)));
      }
    }

    // Deduction Breakdown
    currentY = drawRow(currentY, 'Deduction Breakdown', 'Amount (INR)', false, true);
    currentY = drawRow(currentY, 'Leave Without Pay (LWP)', lwp);
    currentY = drawRow(currentY, 'Provident Fund', pf);
    currentY = drawRow(currentY, 'Professional Tax', profTax);
    if (Number(payroll.esiEmployee)) currentY = drawRow(currentY, 'ESI', Math.round(payroll.esiEmployee));
    if (Number(payroll.tds)) currentY = drawRow(currentY, 'Income Tax (TDS)', Math.round(payroll.tds));
    if (Number(payroll.loanRecovery)) currentY = drawRow(currentY, 'Loan / Advance Recovery', Math.round(payroll.loanRecovery));
    if (Number(payroll.reimbursement)) currentY = drawRow(currentY, 'Expense Reimbursement (added)', Math.round(payroll.reimbursement));
    currentY = drawRow(currentY, 'Remark:', remark);

    // Signature Row
    doc.rect(leftX, currentY, rightX - leftX, 70).stroke();
    if (isWebImage(company?.payslipSignature)) {
      try {
        const signResponse = await axios.get(company!.payslipSignature, { responseType: 'arraybuffer', timeout: 10000 });
        doc.image(signResponse.data, rightX - 160, currentY + 10, { height: 50 });
      } catch (e) {
        console.error('Failed to load sign for PDF:', e.message);
      }
    }
    currentY += 70;

    // Note Row
    doc.rect(leftX, currentY, rightX - leftX, 45).stroke();
    doc.fillColor('#000').fontSize(11).font('Helvetica-Bold').text('Note:', leftX + 8, currentY + 8);
    doc.fontSize(10).font('Helvetica-Oblique').text('This is a system generated pay sheet hence signature not required.', leftX + 8, currentY + 22);

    doc.end();

    return new Promise<Buffer>((resolve) => {
      doc.on('end', () => resolve(Buffer.concat(chunks)));
    });
  }


  /** `releasedHold`: an admin is paying out a full hold now (HR already reviewed it). */
  async markPayrollPaid(payrollId: string, opts: { releasedHold?: boolean } = {}) {
    const payroll = await this.payrollRepository.findOne({
      where: { id: payrollId },
      relations: ['employee']
    });

    if (!payroll) throw new NotFoundException('Payroll not found');
    if (payroll.status === 'hold') {
      throw new BadRequestException('This salary is ON HOLD. Release the hold before marking it paid.');
    }
    if (payroll.status === 'paid') {
      throw new BadRequestException('This payslip is already marked paid.');
    }
    // Same rule as the bank file: a sent payslip, or (when the company allows
    // it) a draft that finance approved. Other drafts must be reviewed first.
    if (payroll.status !== 'sent' && !opts.releasedHold) {
      const settings = payroll.companyId ? await this.hrContext.settings(payroll.companyId) : null;
      const approvedDraft =
        payroll.status === 'draft' &&
        !!settings?.bankFileIncludeApprovedDrafts &&
        String(payroll.financeStatus || '').toLowerCase() === 'approved';
      if (!approvedDraft) {
        throw new BadRequestException('Send the payslip to the employee before marking it paid.');
      }
    }

    payroll.status = 'paid';
    const updated = await this.payrollRepository.save(payroll);
    try {
      const emp = await this.employeeRepository.findOne({
        where: { id: payroll.employeeId },
        relations: ['user']
      });
      if (emp && emp.userId) {
        // A part hold (joining security) is paid later, not now
        const stillHeld = payroll.holdReleasedOn ? 0 : Number(payroll.heldAmount) || 0;
        const netSal = Math.max(0, this.parseSalary(payroll.netSalary) - stillHeld);
        console.log(`[FinanceService] Notifying employee ${emp.id} of payroll payment. Amount: ${netSal}`);
        this.notificationsService.send({
          title: `${await this.companyLabel(payroll.companyId)}: Salary Disbursed`,
          message: `Your salary for ${payroll.month}/${payroll.year} has been marked as PAID. Amount: ₹${netSal.toFixed(2)}.`,
          type: 'both',
          recipientFilter: 'employees',
          recipientIds: [emp.userId],
          companyId: payroll.companyId,
          metadata: {
            type: 'PAYROLL_PAID',
            month: payroll.month,
            year: payroll.year,
            netSalary: netSal,
            status: 'paid',
            employeeName: emp.user ? `${emp.user.firstName} ${emp.user.lastName}` : 'Employee'
          }
        });
      }
    } catch (err) {
      console.error(`[FinanceService] Failed to notify employee on payroll payment:`, err.message);
    }

    return updated;
  }

  async findAllExpenses(
    companyId: string,
    targetCurrency: string = 'INR',
    filters: {
      startDate?: string;
      endDate?: string;
      type?: string;
      category?: string;
      search?: string;
      page?: number;
      limit?: number;
    } = {},
  ): Promise<any[]> {
    const qb = this.expenseRepository
      .createQueryBuilder('expense')
      .leftJoinAndSelect('expense.employee', 'employee')
      .leftJoinAndSelect('employee.user', 'user')
      .where('expense.companyId = :companyId', { companyId })
      .orderBy('expense.date', 'DESC');

    if (filters.startDate) {
      qb.andWhere('expense.date >= :startDate', { startDate: filters.startDate });
    }
    if (filters.endDate) {
      qb.andWhere('expense.date <= :endDate', { endDate: filters.endDate });
    }
    if (filters.type) {
      const t = String(filters.type).trim().toLowerCase();
      if (t === 'income' || t === 'credit') {
        qb.andWhere("LOWER(expense.type) IN ('income', 'credit')");
      } else if (t === 'expense' || t === 'debit') {
        qb.andWhere("LOWER(expense.type) IN ('expense', 'debit')");
      } else {
        qb.andWhere('LOWER(expense.type) = :type', { type: t });
      }
    }
    if (filters.category) {
      qb.andWhere('LOWER(COALESCE(expense.category, \'\')) = :category', {
        category: String(filters.category).trim().toLowerCase(),
      });
    }
    if (filters.search && filters.search.trim()) {
      const term = `%${filters.search.trim().toLowerCase()}%`;
      qb.andWhere(
        "(LOWER(COALESCE(expense.title, '')) LIKE :term OR LOWER(COALESCE(expense.description, '')) LIKE :term OR LOWER(COALESCE(expense.category, '')) LIKE :term)",
        { term },
      );
    }
    if (filters.page && filters.limit) {
      const safePage = Math.max(1, Number(filters.page));
      const safeLimit = Math.min(200, Math.max(1, Number(filters.limit)));
      qb.skip((safePage - 1) * safeLimit).take(safeLimit);
    }

    const expenses = await qb.getMany();

    const target = this.knownCurrency(targetCurrency);
    return expenses.map(e => {
      const amount = Number(e.amount);
      const converted = this.convert(amount, e.currency, target);
      // An entry in a currency with no rate keeps its own amount and currency
      if (Number.isNaN(converted)) {
        return { ...e, originalAmount: amount, originalCurrency: e.currency, amount, currency: e.currency, unconverted: true };
      }
      return {
        ...e,
        originalAmount: amount,
        originalCurrency: e.currency,
        // Converts from whatever was saved (e.g., USD) into the target currency
        amount: converted,
        currency: target
      };
    });
  }

  async updateExpense(id: string, updateData: Partial<Expense>): Promise<Expense> {
    const expense = await this.expenseRepository.findOne({ where: { id }, relations: ['employee', 'employee.user'] });
    if (!expense) throw new NotFoundException('Expense not found');

    const oldProjectId = expense.projectId;

    if (updateData.amount !== undefined) {
      updateData.amount = parseFloat(Number(updateData.amount).toFixed(2));
    }
    if (updateData.currency !== undefined) {
      updateData.currency = this.knownCurrency(updateData.currency);
    }

    // Only these fields may change; the company, employee and payroll links stay.
    const EDITABLE: (keyof Expense)[] = [
      'title', 'description', 'amount', 'category', 'type', 'currency', 'date',
      'status', 'projectId', 'attachmentUrl', 'reviewNote',
    ];
    const changes: Partial<Expense> = {};
    for (const key of EDITABLE) {
      if ((updateData as any)[key] !== undefined) (changes as any)[key] = (updateData as any)[key];
    }
    Object.assign(expense, changes);
    const saved = await this.expenseRepository.save(expense);

    if (saved.projectId) {
      await this.syncProjectPayment(saved.projectId);
    }
    if (oldProjectId && oldProjectId !== saved.projectId) {
      await this.syncProjectPayment(oldProjectId);
    }

    // Notify (Email + FCM)
    const isCredit = saved.type === 'credit' || saved.type === 'income';
    const typeStr = isCredit ? 'Credit (Inward)' : 'Debit (Outward)';
    const statusDisplay = saved.status === 'pending' ? 'Pending' : 'Done';

    const employeeName = expense.employee ? `${expense.employee.user?.firstName || ''} ${expense.employee.user?.lastName || ''}`.trim() : undefined;

    this.notifyFinanceActivity(
      saved.companyId,
      `Financial Transaction Updated: ${saved.title} [${saved.currency} ${saved.amount}]`,
      `Financial transaction "${saved.title}" (${typeStr.toLowerCase()}, ${saved.currency} ${saved.amount}) has been updated.`,
      'both',
      {
        id: saved.id,
        action: 'updated',
        entryType: 'Expense',
        title: saved.title,
        amount: saved.amount,
        currency: saved.currency,
        financeType: saved.type,
        category: saved.category,
        status: saved.status,
        date: saved.date,
        description: saved.description,
        employeeName: employeeName
      }
    );

    return saved;
  }

  async deleteExpense(id: string): Promise<{ message: string }> {
    const expense = await this.expenseRepository.findOne({ where: { id } });
    if (!expense) throw new NotFoundException('Expense not found');
    const projectId = expense.projectId;
    const snapshot = { ...expense };
    await this.expenseRepository.remove(expense);
    if (projectId) {
      await this.syncProjectPayment(projectId);
    }
    // Same alert as create and update
    const isCredit = snapshot.type === 'credit' || snapshot.type === 'income';
    this.notifyFinanceActivity(
      snapshot.companyId,
      `Financial Transaction Deleted: ${snapshot.title} [${snapshot.currency} ${snapshot.amount}]`,
      `Financial transaction "${snapshot.title}" (${isCredit ? 'credit (inward)' : 'debit (outward)'}, ${snapshot.currency} ${snapshot.amount}) has been deleted.`,
      'both',
      {
        id: snapshot.id,
        action: 'deleted',
        entryType: 'Expense',
        title: snapshot.title,
        amount: snapshot.amount,
        currency: snapshot.currency,
        financeType: snapshot.type,
        category: snapshot.category,
        status: snapshot.status,
        date: snapshot.date,
        description: snapshot.description,
      },
    );
    return { message: 'Expense deleted successfully' };
  }

  // turnover & summary
  async getFinancialSummary(
    companyId: string,
    month?: number,
    year?: number,
    targetCurrency: string = 'INR',
    startDate?: string,
    endDate?: string,
  ) {
    targetCurrency = this.knownCurrency(targetCurrency);
    const pad = (n: number) => String(n).padStart(2, '0');
    const isDay = (v?: string) => !!v && /^\d{4}-\d{2}-\d{2}$/.test(v);

    // Filtered in SQL: only the period asked for is loaded.
    const eq = this.expenseRepository.createQueryBuilder('e').where('e.companyId = :companyId', { companyId });
    const pq = this.payrollRepository
      .createQueryBuilder('p')
      .where('p.companyId = :companyId', { companyId })
      .andWhere('p.status IN (:...st)', { st: ['paid', 'sent'] });

    if (isDay(startDate) || isDay(endDate)) {
      if (isDay(startDate)) {
        eq.andWhere('e.date >= :startDate', { startDate });
        const [y, m] = startDate!.split('-').map(Number);
        pq.andWhere('(p.year * 100 + p.month) >= :fromYm', { fromYm: y * 100 + m });
      }
      if (isDay(endDate)) {
        eq.andWhere('e.date <= :endDate', { endDate });
        const [y, m] = endDate!.split('-').map(Number);
        pq.andWhere('(p.year * 100 + p.month) <= :toYm', { toYm: y * 100 + m });
      }
    } else if (month || year) {
      const m = Number(month) || 0;
      const y = Number(year) || 0;
      if (y && m) {
        const last = new Date(y, m, 0).getDate();
        eq.andWhere('e.date BETWEEN :from AND :to', { from: `${y}-${pad(m)}-01`, to: `${y}-${pad(m)}-${pad(last)}` });
      } else if (y) {
        eq.andWhere('e.date BETWEEN :from AND :to', { from: `${y}-01-01`, to: `${y}-12-31` });
      } else if (m) {
        eq.andWhere('EXTRACT(MONTH FROM e.date) = :m', { m });
      }
      if (m) pq.andWhere('p.month = :pm', { pm: m });
      if (y) pq.andWhere('p.year = :py', { py: y });
    }

    // Expense claims paid back through a payslip are already inside that
    // payslip's net salary: counting them again would double the money out.
    eq.andWhere('NOT (COALESCE(e.isClaim, false) = true AND e.reimbursedPayrollId IS NOT NULL)');

    const [expensesAll, payrolls] = await Promise.all([eq.getMany(), pq.getMany()]);
    // One rule for the website and the app: an entry counts once it is done
    // (approved or paid); pending and rejected ones are only counted.
    const settled = (e: Expense) => ['approved', 'paid'].includes(String(e.status || '').toLowerCase());
    const pendingCount = expensesAll.filter((e) => !settled(e) && String(e.status || '').toLowerCase() !== 'rejected').length;
    // Entries in a currency with no rate are left out (and counted) instead of guessed.
    const known = expensesAll.filter((e) => !!this.rates[String(e.currency || 'INR').toUpperCase()]);
    const skippedUnknownCurrency = expensesAll.length - known.length;
    const expenses = known.filter(settled);

    // Normalized totals (all converted to targetCurrency)
    const totalDebit = expenses
      .filter((e) => e.type === 'debit' || e.type === 'expense')
      .reduce((sum, e) => sum + this.convert(Number(e.amount), e.currency, targetCurrency), 0);

    const totalCredit = expenses
      .filter((e) => e.type === 'credit' || e.type === 'income')
      .reduce((sum, e) => sum + this.convert(Number(e.amount), e.currency, targetCurrency), 0);

    // Filter payrolls for those specifically in this period if possible, 
    // though payroll records usually have month/year fields.
    const totalPayroll = payrolls.reduce(
      (sum, p) => sum + this.convert(Number(p.netSalary), 'INR', targetCurrency),
      0,
    );

    const totalOutgoing = totalDebit + totalPayroll;

    return {
      totalDebit,
      totalCredit,
      totalExpenses: totalDebit,
      totalPayroll,
      grandTotalOutgoing: totalOutgoing,
      turnover: totalCredit, // Using totalCredit/income as turnover
      netBalance: totalCredit - totalOutgoing,
      expenseCount: expenses.length,
      payrollCount: payrolls.length,
      skippedUnknownCurrency,
      pendingCount,
      currency: targetCurrency.toUpperCase()
    };
  }

  async findPayrollById(id: string): Promise<Payroll | null> {
    return this.payrollRepository.findOne({ where: { id }, relations: ['employee', 'employee.user'] });
  }

  // ── Salary holds ──────────────────────────────────────────────────────

  /** Throws unless the held amount may be paid now (or `force` is set). */
  private async assertReleasable(payroll: Payroll, force: boolean) {
    if (force) return;
    const company = await this.companyRepository.findOne({ where: { id: payroll.companyId } });
    const releaseDays = Number(company?.holdReleaseDays ?? 45);
    const exit = (await this.decidedExitsByEmployee([payroll.employeeId])).get(payroll.employeeId);
    const releaseDate = this.resolveReleaseDate(payroll, exit, releaseDays);
    const today = todayIst();
    if (releaseDate && releaseDate > today) {
      throw new BadRequestException(
        `This held salary is payable from ${releaseDate} (${releaseDays} days after the last working day). Choose "release early" to pay it now.`,
      );
    }
    if (!releaseDate && payroll.holdType === 'joining_security') {
      throw new BadRequestException(
        'This joining security is held until the employee leaves. Choose "release early" to pay it now.',
      );
    }
  }

  /**
   * Pay out a held amount. A full hold moves the payslip to `status`
   * (draft for review, or paid); a part hold keeps the payslip status.
   */
  async releaseHold(
    id: string,
    body: { status?: 'draft' | 'paid'; notes?: string; force?: boolean },
    user: any,
  ) {
    const payroll = await this.payrollRepository.findOne({ where: { id }, relations: ['employee', 'employee.user'] });
    if (!payroll) throw new NotFoundException('Payroll not found');
    if (!this.hasOpenHold(payroll)) throw new BadRequestException('This payslip has no salary on hold');
    await this.assertReleasable(payroll, Boolean(body?.force));

    const today = todayIst();
    const adminName = [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim() || user?.email || 'Admin';
    const target = body?.status === 'paid' ? 'paid' : 'draft';
    const entry = `[Held salary ₹${Math.round(Number(payroll.heldAmount) || 0)} released by ${adminName} on ${today}]${
      body?.force ? ' (released early)' : ''
    }${body?.notes ? ` | Notes: ${String(body.notes).trim()}` : ''}`;

    const wasFullHold = payroll.status === 'hold';
    payroll.holdReleasedOn = today;
    payroll.notes = payroll.notes ? `${payroll.notes} | ${entry}` : entry;
    if (wasFullHold) payroll.status = 'draft';
    await this.payrollRepository.save(payroll);

    // markPayrollPaid sets 'paid' and tells the employee the amount
    if (wasFullHold && target === 'paid') return this.markPayrollPaid(id, { releasedHold: true });

    // Part hold paid out separately: tell the employee
    if (!wasFullHold && payroll.employee?.userId) {
      try {
        await this.notificationsService.send({
          title: 'Held salary released',
          message: `₹${Math.round(Number(payroll.heldAmount) || 0)} held from your ${payroll.month}/${payroll.year} salary has been released.`,
          type: 'both',
          recipientFilter: 'employees',
          recipientIds: [payroll.employee.userId],
          companyId: payroll.companyId,
          metadata: { type: 'PAYROLL_HOLD_RELEASED', payrollId: id },
        });
      } catch (err) {
        console.error('[FinanceService] Hold release notification failed:', err?.message);
      }
    }
    return payroll;
  }

  /**
   * Every payslip with salary held back, with when it becomes payable.
   * state: until_exit | waiting | due | no_date | released
   */
  async listSalaryHolds(companyId: string, opts: { state?: string; employeeId?: string } = {}) {
    const qb = this.payrollRepository
      .createQueryBuilder('payroll')
      .leftJoinAndSelect('payroll.employee', 'employee')
      .leftJoinAndSelect('employee.user', 'user')
      .leftJoinAndSelect('employee.department', 'department')
      .where(new Brackets((b) => {
        b.where('payroll.companyId = :companyId', { companyId }).orWhere('employee.companyId = :companyId', { companyId });
      }))
      .andWhere(new Brackets((b) => {
        b.where("payroll.status = 'hold'").orWhere('payroll.heldAmount > 0');
      }))
      .andWhere('(employee.isDeleted IS FALSE OR employee.isDeleted IS NULL)')
      .orderBy('payroll.year', 'DESC')
      .addOrderBy('payroll.month', 'DESC');
    if (opts.employeeId) qb.andWhere('payroll.employeeId = :employeeId', { employeeId: opts.employeeId });
    const payrolls = await qb.getMany();

    const company = await this.companyRepository.findOne({ where: { id: companyId } });
    const releaseDays = Number(company?.holdReleaseDays ?? 45);
    const exits = await this.decidedExitsByEmployee([...new Set(payrolls.map((p) => p.employeeId))]);
    const today = todayIst();

    const rows = payrolls.map((p) => {
      const exit = exits.get(p.employeeId);
      const releaseDate = this.resolveReleaseDate(p, exit, releaseDays);
      const state = this.holdState(p, releaseDate, today);
      const daysLeft = releaseDate && !p.holdReleasedOn
        ? Math.round((Date.parse(releaseDate) - Date.parse(today)) / 86400000)
        : null;
      const u = p.employee?.user;
      return {
        id: p.id,
        employeeId: p.employeeId,
        employeeName: [u?.firstName, u?.lastName].filter(Boolean).join(' ') || u?.email || 'Employee',
        employeeCode: p.employee?.employeeCode || null,
        employeeStatus: p.employee?.status || 'active',
        department: (p.employee as any)?.department?.name || null,
        month: p.month,
        year: p.year,
        status: p.status,
        netSalary: p.netSalary,
        heldAmount: Number(p.heldAmount) || (p.status === 'hold' ? p.netSalary : 0),
        holdType: p.holdType || 'manual',
        lastWorkingDay: exit?.lastWorkingDay || null,
        releaseDate,
        releasedOn: p.holdReleasedOn ? toDateString(p.holdReleasedOn as any) : null,
        daysLeft,
        state,
      };
    });

    const open = rows.filter((r) => r.state !== 'released');
    const sum = (list: typeof rows) => list.reduce((a, r) => a + (Number(r.heldAmount) || 0), 0);
    const filtered =
      !opts.state || opts.state === 'all' ? rows
        : opts.state === 'open' ? open
        : rows.filter((r) => r.state === opts.state);

    return {
      policy: {
        exitHoldMonths: Number(company?.exitHoldMonths) || 0,
        joiningHoldDays: Number(company?.joiningHoldDays) || 0,
        holdReleaseDays: releaseDays,
      },
      summary: {
        heldCount: open.length,
        heldAmount: Math.round(sum(open)),
        dueCount: open.filter((r) => r.state === 'due').length,
        dueAmount: Math.round(sum(open.filter((r) => r.state === 'due'))),
      },
      rows: filtered,
    };
  }

  async updatePayroll(id: string, data: Partial<Payroll>): Promise<Payroll> {
    const payroll = await this.payrollRepository.findOne({ where: { id }, relations: ['employee', 'employee.user'] });
    if (!payroll) throw new NotFoundException('Payroll not found');

    // Only these fields may be edited; employee, company, month and year stay.
    // Net salary is always worked out here, never taken from the caller.
    const EDITABLE = ['basicSalary', 'allowances', 'deductions', 'overtime', 'status', 'notes', 'financeStatus', 'holdReleaseDate', 'forceRelease'];
    const picked: any = {};
    for (const key of EDITABLE) if ((data as any)?.[key] !== undefined) picked[key] = (data as any)[key];
    data = picked;

    // A SENT payslip goes back to draft only through Reopen (who / why is kept).
    if (payroll.status === 'sent' && data.status !== undefined && ['draft', 'pending'].includes(String(data.status))) {
      throw new BadRequestException('This payslip was already sent. Use Reopen to move it back to draft.');
    }

    // A PAID payslip is final: only its notes and finance approval may change.
    if (payroll.status === 'paid') {
      const same = (k: string) =>
        k === 'status' ? data.status === 'paid'
          : ['basicSalary', 'allowances', 'deductions', 'overtime'].includes(k)
            ? Number((data as any)[k]) === Number((payroll as any)[k] || 0)
            : false;
      const blocked = Object.keys(data).filter((k) => !['notes', 'financeStatus'].includes(k) && !same(k));
      if (blocked.length) {
        throw new BadRequestException('This salary is already PAID, so its amounts and status can no longer be changed.');
      }
    }

    if (payroll.status !== 'paid' && (data.basicSalary !== undefined || data.allowances !== undefined || data.deductions !== undefined || data.overtime !== undefined)) {
      const basic = Number(data.basicSalary !== undefined ? data.basicSalary : payroll.basicSalary);
      const allowances = Number(data.allowances !== undefined ? data.allowances : (payroll.allowances || 0));
      const deductions = Number(data.deductions !== undefined ? data.deductions : (payroll.deductions || 0));
      // Overtime and claim refunds are part of the payslip too
      const overtime = Number(data.overtime !== undefined ? data.overtime : (payroll.overtime || 0));
      const reimbursement = Number(payroll.reimbursement || 0);
      data.netSalary = Math.max(0, basic + allowances + overtime + reimbursement - deductions);
    }

    // Hold fields are managed here and by releaseHold(), never set directly
    const { holdType, heldAmount, holdReleaseDate, holdReleasedOn, forceRelease, ...rest } = data as any;
    data = rest;
    const wasHold = payroll.status === 'hold';
    const goesHold = data.status === 'hold';
    if (goesHold && !wasHold) {
      payroll.holdType = 'manual';
      payroll.holdReleasedOn = null;
      if (holdReleaseDate) payroll.holdReleaseDate = holdReleaseDate;
    } else if (wasHold && data.status && !goesHold) {
      // Leaving hold through a plain status change counts as a release
      await this.assertReleasable(payroll, Boolean(forceRelease));
      payroll.holdReleasedOn = todayIst();
    }

    Object.assign(payroll, data);
    if (payroll.status === 'hold') payroll.heldAmount = Number(payroll.netSalary) || 0;
    const saved = await this.payrollRepository.save(payroll);

    // Tell the employee their salary is on hold (no amount in the message).
    if (goesHold && !wasHold && saved.employee?.userId) {
      this.notificationsService
        .send({
          title: `${await this.companyLabel(saved.companyId)}: Salary on hold`,
          message: `Your salary for ${saved.month}/${saved.year} is on hold for now. Please contact HR for details.`,
          type: 'push',
          recipientFilter: 'employees',
          recipientIds: [saved.employee.userId],
          companyId: saved.companyId,
          metadata: { type: 'PAYROLL_HOLD', month: saved.month, year: saved.year, status: 'hold' },
        })
        .catch((err) => console.error('[FinanceService] Failed to notify employee of hold:', err?.message));
    }

    // Notification Logic for Finance Team
    if (data.financeStatus) {
      const statusDisplay = saved.financeStatus === 'pending' ? 'Requested' : 'Approved';
      const empName = saved.employee?.user ? `${saved.employee.user.firstName} ${saved.employee.user.lastName || ''}`.trim() : 'Employee';
      const netSalary = saved.netSalary || 0;

      this.notifyFinanceActivity(
        saved.companyId,
        `Financial Entry ${statusDisplay}: Payroll — ${empName}`,
        `The payroll entry for ${empName} (${saved.month}/${saved.year}) has been updated to ${statusDisplay.toLowerCase()}. Amount is INR ${netSalary}.`,
        'both',
        {
          id: saved.id,
          entryType: 'Payroll',
          title: `Payroll for ${empName}`,
          amount: netSalary,
          currency: 'INR',
          month: saved.month,
          year: saved.year,
          status: saved.financeStatus,
          description: saved.notes,
          employeeName: empName
        }
      );
    }

    return saved;
  }

  async saveCustomHtml(id: string, customPayslipHtml: string, customEmailBodyHtml: string): Promise<Payroll> {
    const payroll = await this.payrollRepository.findOne({ where: { id } });
    if (!payroll) throw new NotFoundException('Payroll not found');
    if (payroll.status === 'paid') {
      throw new BadRequestException('This salary is already PAID, so its payslip can no longer be changed.');
    }
    // Display only: amounts stay as on the record (see applyRecordAmountsToHtml)
    payroll.customPayslipHtml = this.applyRecordAmountsToHtml(customPayslipHtml, payroll);
    payroll.customEmailBodyHtml = customEmailBodyHtml;
    return this.payrollRepository.save(payroll);
  }

  /**
   * Payslip HTML is display only. Its amount boxes (gross, allowances,
   * overtime, deductions, net, LWP) are set to the payroll record's numbers, so
   * the PDF can never show a different amount from what is saved and paid.
   */
  private applyRecordAmountsToHtml(html: string, payroll: Payroll): string {
    if (!html) return html;
    const amounts: Record<string, number> = {
      grossSalary: payroll.basicSalary,
      allowances: payroll.allowances,
      overtime: payroll.overtime,
      deductions: payroll.deductions,
      netPayable: payroll.netSalary,
      lwp: payroll.leaveDeduction,
    };
    let res = html;
    for (const [id, raw] of Object.entries(amounts)) {
      const value = String(Math.round(Number(raw) || 0));
      const regex = new RegExp(`<input[^>]*id\\s*=\\s*["']${id}["'][^>]*>`, 'gi');
      res = res.replace(regex, (tag) =>
        /value\s*=/i.test(tag)
          ? tag.replace(/value\s*=\s*["'][^"']*["']/i, `value="${value}"`)
          : tag.replace(/\s*\/?>$/, ` value="${value}">`),
      );
    }
    return res;
  }

  async deletePayroll(id: string): Promise<{ message: string }> {
    const payroll = await this.payrollRepository.findOne({ where: { id } });
    if (!payroll) throw new NotFoundException('Payroll not found');
    // A sent or paid payslip took real loan recoveries and paid real claims;
    // deleting it would give those back and pay them again next month.
    if (payroll.status === 'sent' || payroll.status === 'paid') {
      throw new BadRequestException(`A ${payroll.status} payslip cannot be deleted. Reopen it first.`);
    }
    // A reopened payslip was sent once: its recoveries and claim refunds
    // really happened, so they stay. Only a never-sent draft gives them back.
    if (!payroll.reopenedAt) await this.payrollExtras.rollbackExtras(payroll.id);
    await this.payrollRepository.remove(payroll);
    return { message: 'Payroll deleted successfully' };
  }

  /**
   * Move a sent or paid payslip back to draft so it can be corrected and sent
   * again. Company admin or platform admin only, and only while the company's
   * allowReopenPayslips HR setting is on. Loan recoveries and claim links stay
   * as they are; who / when / why is saved on the payslip and in the audit log.
   */
  async reopenPayroll(id: string, reason: string, user: any): Promise<Payroll> {
    const payroll = await this.payrollRepository.findOne({ where: { id }, relations: ['employee'] });
    if (!payroll) throw new NotFoundException('Payroll not found');
    const why = String(reason || '').trim();
    if (why.length < 3) throw new BadRequestException('Give a reason for reopening this payslip.');
    if (payroll.status !== 'sent' && payroll.status !== 'paid') {
      throw new BadRequestException('Only a sent or paid payslip can be reopened.');
    }
    const companyId = payroll.companyId || payroll.employee?.companyId;
    if (companyId && !(await this.hrContext.settings(companyId)).allowReopenPayslips) {
      throw new ForbiddenException('Reopening payslips is turned off for this company. Turn it on in payroll settings.');
    }
    const who = this.hrContext.actorName(user);
    const from = payroll.status;
    payroll.reopenedFromStatus = from;
    payroll.reopenedAt = new Date();
    payroll.reopenedBy = who;
    payroll.reopenReason = why;
    payroll.status = 'draft';
    const stamp = `Reopened from ${from} by ${who} on ${todayIst()}: ${why}`;
    payroll.notes = payroll.notes ? `${payroll.notes}\n${stamp}` : stamp;
    const saved = await this.payrollRepository.save(payroll);
    if (user?.id) {
      await this.auditLogs
        .log(user.id, 'PAYSLIP_REOPENED', 'payroll', {
          payrollId: saved.id, employeeId: saved.employeeId, companyId,
          month: saved.month, year: saved.year, from, reason: why,
        })
        .catch(() => undefined);
    }
    return saved;
  }

  async sendPayrollEmail(id: string, customHtml?: string, customNotes?: string) {
    const payroll = await this.payrollRepository.findOne({
      where: { id },
      relations: ['employee', 'employee.user', 'employee.company']
    });

    if (!payroll) throw new NotFoundException('Payroll not found');
    if (!payroll.employee?.user?.email) throw new Error('Employee email not found');

    await this.assertCanSendTo(payroll.employee);

    if (payroll.status === 'hold') {
      throw new BadRequestException('Cannot send salary slip email while payroll is ON HOLD. Please release the hold first.');
    }

    // A PAID payslip gets a copy only: nothing on it changes.
    const isPaid = payroll.status === 'paid';
    if (customNotes !== undefined && !isPaid) {
      payroll.notes = customNotes;
      await this.payrollRepository.save(payroll);
    }

    const netSal = this.parseSalary(payroll.netSalary);

    if (customHtml) {
      customHtml = this.interpolatePayrollHtml(customHtml, payroll);
    }

    // Generate PDF for attachment
    const pdfBuffer = await this.generatePayrollSlip(id);

    await this.notificationsService.send({
      title: `${await this.companyLabel(payroll.companyId)}: Salary Slip Generated`,
      message: `Your salary slip for ${payroll.month}/${payroll.year} has been generated. Please find the attached payslip for your records.`,
      type: 'email',
      recipientFilter: 'employees',
      recipientIds: [payroll.employee.userId],
      companyId: payroll.companyId,
      attachments: [
        {
          filename: `${(payroll.employee?.user?.firstName || 'Employee').replace(/ /g, '_')}_Salary_slip_${payroll.month}-${payroll.year}.pdf`,
          content: pdfBuffer,
          contentType: 'application/pdf'
        }
      ],
      metadata: {
        type: 'PAYROLL_GENERATED',
        month: payroll.month,
        year: payroll.year,
        netSalary: netSal,
        useCustomHtml: !!customHtml,
        customHtml: customHtml || undefined
      }
    });

    if (!isPaid) {
      payroll.status = 'sent';
      await this.payrollRepository.save(payroll);
    }

    return { message: 'Email sent successfully with attachment' };
  }

  generateStandardPayslipId(payroll: any): string {
    if (!payroll) return 'PAY-STANDARD-REF';
    const employee = payroll.employee || {};
    const company = employee.company || payroll.company || {};
    const companyName = company.name || 'COMP';
    const companyPrefix = companyName.replace(/[^a-zA-Z0-9]/g, '').slice(0, 5).toUpperCase() || 'COMP';

    const monthNum = Number(payroll.month || new Date().getMonth() + 1);
    const yearNum = Number(payroll.year || new Date().getFullYear());
    const monthPadded = String(monthNum).padStart(2, '0');
    const yearStr = String(yearNum);

    const empCode = (employee.employeeCode || payroll.employeeCode || 'EMP').toUpperCase();

    let rawId = String(payroll.id || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
    if (rawId.startsWith('PAYROLL')) {
      rawId = rawId.replace('PAYROLL', '');
    }
    const suffix = rawId && rawId.length >= 6
      ? rawId.slice(-6)
      : ((Math.abs((yearNum * 100 + monthNum) * 31 + empCode.split('').reduce((a, c) => a + c.charCodeAt(0), 0)) * 7919) % 16777215).toString(16).padStart(6, '0').toUpperCase();

    return `${companyPrefix}-PAY-${yearStr}${monthPadded}-${empCode}-${suffix}`;
  }

  interpolatePayrollHtml(html: string, payroll: Payroll): string {
    if (!html) return '';
    let res = html;

    const payslipId = this.generateStandardPayslipId(payroll);
    const user = payroll.employee?.user;
    const employeeName = user ? `${user.firstName || ''} ${user.lastName || ''}`.trim() || 'Valued Employee' : 'Valued Employee';
    const employeeCode = payroll.employee?.employeeCode || 'DIF0001';

    const monthNum = payroll.month || new Date().getMonth() + 1;
    const yearNum = payroll.year || new Date().getFullYear();
    const monthNames = [
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December'
    ];
    const monthName = monthNames[monthNum - 1] || 'Current Month';
    const shortMonth = monthName.slice(0, 3);
    const yearStr = yearNum.toString();
    const monthYear = `${monthName} ${yearStr}`;

    const lastDay = new Date(yearNum, monthNum, 0).getDate();
    const lastDayPadded = String(lastDay).padStart(2, '0');
    const payPeriod = `01-${shortMonth}-${yearStr} to ${lastDayPadded}-${shortMonth}-${yearStr}`;

    const netNum = Number(payroll.netSalary || payroll.basicSalary || 0);
    const netFormatted = netNum.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const basicFormatted = Number(payroll.basicSalary || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    // `deductions` already includes the leave, half-day and late cuts
    const deductionsFormatted = Number(payroll.deductions || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

    const bankName = (payroll.employee as any)?.bankName || 'Registered Bank';
    const rawAccount = String((payroll.employee as any)?.accountNumber || '').trim();
    const accountEnding = rawAccount.length >= 4 ? rawAccount.slice(-4) : (rawAccount || 'XXXX');

    // 0. Payslip ID / Reference (Long & Standard: e.g. ACME-PAY-202611-EMP0012-279057)
    res = res.replace(/\[(payslip\s*id|payslip\s*no|payslip\s*number|slip\s*id|payslip-id|payslip_id|payslip)\]/gi, payslipId);
    res = res.replace(/\{(\s*payslipId|\s*payslip_id|\s*payslipNo|\s*payslipNumber\s*)\}/gi, payslipId);
    res = res.replace(/\$\{(\s*payslipId|\s*payslip_id|\s*payslipNo|\s*payslipNumber|\s*slipId\s*)\}/gi, payslipId);

    // 1. Employee Name
    res = res.replace(/\[(employee\s*name|name|emp\s*name)\]/gi, employeeName);
    res = res.replace(/\{(\s*employeeName|\s*empName|\s*name\s*)\}/gi, employeeName);
    res = res.replace(/\$\{(\s*employeeName|\s*empName|\s*name\s*)\}/gi, employeeName);

    // 2. Month Year
    res = res.replace(/\[(month\s*year|month\s*-\s*year|monthyear)\]/gi, monthYear);
    res = res.replace(/\{(\s*monthYear|\s*month_year\s*)\}/gi, monthYear);
    res = res.replace(/\$\{(\s*monthYear|\s*month_year\s*)\}/gi, monthYear);

    // 3. Month & Year
    res = res.replace(/\[(month|pay\s*month)\]/gi, monthName);
    res = res.replace(/\{(\s*month\s*)\}/gi, monthName);
    res = res.replace(/\$\{(\s*month\s*)\}/gi, monthName);

    res = res.replace(/\[(year|pay\s*year)\]/gi, yearStr);
    res = res.replace(/\{(\s*year\s*)\}/gi, yearStr);
    res = res.replace(/\$\{(\s*year\s*)\}/gi, yearStr);

    // 4. Employee ID / Code
    res = res.replace(/\[(employee\s*id|emp\s*id|employee\s*code|emp\s*code|dif\s*0+x*|dif00xx)\]/gi, employeeCode);
    res = res.replace(/\{(\s*employeeId|\s*employeeCode|\s*empId|\s*empCode\s*)\}/gi, employeeCode);
    res = res.replace(/\$\{(\s*employeeId|\s*employeeCode|\s*empId|\s*empCode|\s*code\s*)\}/gi, employeeCode);

    // 5. Pay Period
    res = res.replace(/\[(pay\s*period|01-month-year\s+to\s+end-month-year|01-month-year\s+to\s+end\s+month-year)\]/gi, payPeriod);
    res = res.replace(/\[01-[a-z0-9_-]+\s+to\s+[a-z0-9_-]+\]/gi, payPeriod);
    res = res.replace(/\{(\s*payPeriod|\s*pay_period\s*)\}/gi, payPeriod);
    res = res.replace(/\$\{(\s*payPeriod|\s*pay_period\s*)\}/gi, payPeriod);

    // 6. Net Amount
    res = res.replace(/₹\s*\[(net\s*amount|net\s*credited|net\s*salary|salary|amount)\]/gi, `₹${netFormatted}`);
    res = res.replace(/INR\s*\[(net\s*amount|net\s*credited|net\s*salary|salary|amount)\]/gi, `INR ${netFormatted}`);
    res = res.replace(/\[(net\s*amount|net\s*credited|net\s*salary|net\s*payable|salary)\]/gi, netFormatted);
    res = res.replace(/\{(\s*netSalary|\s*netAmount|\s*netCredited|\s*salary\s*)\}/gi, netFormatted);
    res = res.replace(/\$\{(\s*netSalary|\s*netAmount|\s*netCredited|\s*salary|\s*amount\s*)\}/gi, netFormatted);

    // 7. Bank Name & Account
    res = res.replace(/\[(bank\s*name|bank)\]/gi, bankName);
    res = res.replace(/\{(\s*bankName|\s*bank\s*)\}/gi, bankName);
    res = res.replace(/\$\{(\s*bankName|\s*bank\s*)\}/gi, bankName);

    res = res.replace(/\[(xxxx|account\s*number|acc\s*no|ac\s*no)\]/gi, accountEnding);
    res = res.replace(/\{(\s*accountNumber|\s*account_number\s*)\}/gi, accountEnding);
    res = res.replace(/\$\{(\s*accountNumber|\s*account_number\s*)\}/gi, accountEnding);

    // 8. Basic & Deductions
    res = res.replace(/₹\s*\[(gross\s*salary|basic\s*salary)\]/gi, `₹${basicFormatted}`);
    res = res.replace(/\[(gross\s*salary|basic\s*salary)\]/gi, basicFormatted);
    res = res.replace(/\{(\s*grossSalary|\s*basicSalary\s*)\}/gi, basicFormatted);
    res = res.replace(/\$\{(\s*grossSalary|\s*basicSalary\s*)\}/gi, basicFormatted);

    res = res.replace(/₹\s*\[(deductions|total\s*deductions)\]/gi, `₹${deductionsFormatted}`);
    res = res.replace(/\[(deductions|total\s*deductions)\]/gi, deductionsFormatted);
    res = res.replace(/\{(\s*deductions\s*)\}/gi, deductionsFormatted);
    res = res.replace(/\$\{(\s*deductions\s*)\}/gi, deductionsFormatted);

    if (!/<(p|div|table|ul|ol|h[1-6]|br)[^>]*>/i.test(res)) {
      res = res.replace(/\r?\n/g, '<br/>');
    }

    return res;
  }
}
