import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { Leave } from '../leaves/leave.entity';
import { Attendance } from '../attendance/attendance.entity';
import { Employee } from '../employees/employee.entity';
import { CompOffRequest, LeaveLedgerEntry, LeaveType } from './hr.entities';
import { HrContext, countWorkingDays, dateOnly, employeeName, round2, todayIst } from './hr.common';
import { CarryForwardDto, CompOffDto, DecisionDto, LeaveAdjustDto, LeaveEncashDto, LeaveTypeDto } from './hr.dto';

/** The leave types every new company starts with. HR can edit or switch them off. */
const STANDARD_TYPES: Array<Partial<LeaveType>> = [
  { name: 'Casual Leave', code: 'CL', color: '#0ea5e9', annualQuota: 12, accrual: 'monthly', carryForwardMax: 0, sortOrder: 1 },
  { name: 'Sick Leave', code: 'SL', color: '#f43f5e', annualQuota: 6, accrual: 'yearly', carryForwardMax: 0, sortOrder: 2 },
  { name: 'Earned Leave', code: 'EL', color: '#10b981', annualQuota: 15, accrual: 'monthly', carryForwardMax: 30, encashable: true, sortOrder: 3 },
  { name: 'Compensatory Off', code: 'CO', color: '#f59e0b', annualQuota: 0, accrual: 'yearly', isCompOff: true, sortOrder: 4 },
  { name: 'Loss of Pay', code: 'LOP', color: '#64748b', annualQuota: 0, accrual: 'yearly', paid: false, allowNegative: true, sortOrder: 5 },
];

const APPROVED = ['APPROVED', 'approved'];
const PENDING = ['PENDING', 'pending'];

export interface LeaveBalance {
  leaveTypeId: string;
  code: string;
  name: string;
  color: string;
  paid: boolean;
  allowNegative: boolean;
  encashable: boolean;
  accrued: number;
  carriedForward: number;
  adjusted: number;
  used: number;
  pending: number;
  available: number;
}

const halfRound = (n: number) => Math.round(n * 2) / 2;

@Injectable()
export class LeavePolicyService {
  constructor(
    private readonly ctx: HrContext,
    @InjectRepository(LeaveType) private readonly types: Repository<LeaveType>,
    @InjectRepository(LeaveLedgerEntry) private readonly ledger: Repository<LeaveLedgerEntry>,
    @InjectRepository(CompOffRequest) private readonly compOffs: Repository<CompOffRequest>,
    @InjectRepository(Leave) private readonly leaves: Repository<Leave>,
    @InjectRepository(Attendance) private readonly attendance: Repository<Attendance>,
  ) {}

  // ── Types ───────────────────────────────────────────────────────────────

  /** Company leave types; seeds the standard set the first time. */
  async typesFor(companyId: string, includeInactive = false): Promise<LeaveType[]> {
    let rows = await this.types.find({ where: { companyId }, order: { sortOrder: 'ASC', name: 'ASC' } });
    if (!rows.length) {
      // Casual leave follows the quota the company already configured
      const company = await this.ctx.company(companyId);
      const cl = Number((company as any)?.casualLeavesPerYear) || 12;
      await this.types.save(STANDARD_TYPES.map((t) => this.types.create({
        ...t, companyId, annualQuota: t.code === 'CL' ? cl : t.annualQuota,
      })));
      rows = await this.types.find({ where: { companyId }, order: { sortOrder: 'ASC', name: 'ASC' } });
    }
    return includeInactive ? rows : rows.filter((r) => r.active);
  }

  async listTypes(user: any) {
    const companyId = this.ctx.companyId(user);
    return this.typesFor(companyId, this.ctx.isHr(user));
  }

  async createType(user: any, dto: LeaveTypeDto) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    const code = dto.code.toUpperCase();
    if (await this.types.findOne({ where: { companyId, code } })) {
      throw new ConflictException(`A leave type with code ${code} already exists`);
    }
    return this.types.save(this.types.create({ ...dto, code, companyId }));
  }

  async updateType(user: any, id: string, dto: Partial<LeaveTypeDto>) {
    this.ctx.assertHr(user);
    const row = await this.types.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Leave type not found');
    this.ctx.assertSameCompany(user, row.companyId);
    if (dto.code) {
      const code = dto.code.toUpperCase();
      const clash = await this.types.findOne({ where: { companyId: row.companyId, code } });
      if (clash && clash.id !== id) throw new ConflictException(`Code ${code} is already used`);
      dto.code = code;
    }
    Object.assign(row, dto);
    return this.types.save(row);
  }

  // ── Matching leaves to types ─────────────────────────────────────────────

  /** Older leave rows only have a free-text type ("casual", "sick"…). */
  private matchType(leave: Leave, types: LeaveType[]): LeaveType | undefined {
    if (leave.leaveTypeId) return types.find((t) => t.id === leave.leaveTypeId);
    const raw = String(leave.type || '').trim().toLowerCase();
    if (!raw) return undefined;
    return types.find((t) => t.code.toLowerCase() === raw || t.name.toLowerCase() === raw)
      || types.find((t) => t.name.toLowerCase().startsWith(raw.split(/[\s_-]/)[0]));
  }

  resolveType(types: LeaveType[], typeIdOrName?: string | null): LeaveType | undefined {
    if (!typeIdOrName) return undefined;
    return types.find((t) => t.id === typeIdOrName)
      || this.matchType({ type: typeIdOrName } as Leave, types);
  }

  leaveDays(leave: Pick<Leave, 'startDate' | 'endDate' | 'days' | 'halfDay'>, cal: any): number {
    if (leave.days != null && Number.isFinite(Number(leave.days))) return Number(leave.days);
    const start = dateOnly(leave.startDate)!;
    const end = dateOnly(leave.endDate)!;
    if (leave.halfDay && start === end) return 0.5;
    return countWorkingDays(start, end, cal);
  }

  // ── Balances ─────────────────────────────────────────────────────────────

  /** What a type grants an employee in a year, by accrual rule and joining date. */
  private accrued(type: LeaveType, emp: Employee, year: number, asOf: string): number {
    const quota = Number(type.annualQuota) || 0;
    if (!quota) return 0;
    const hire = dateOnly(emp.hireDate);
    const hireYear = hire ? Number(hire.slice(0, 4)) : 0;
    if (hireYear > year) return 0;
    // First month that counts: January, or the joining month in the joining year
    const firstMonth = hire && hireYear === year ? Number(hire.slice(5, 7)) : 1;
    const asOfYear = Number(asOf.slice(0, 4));
    const lastMonth = asOfYear > year ? 12 : asOfYear < year ? 0 : Number(asOf.slice(5, 7));
    if (type.accrual === 'monthly') {
      const months = Math.max(0, lastMonth - firstMonth + 1);
      return halfRound((quota / 12) * months);
    }
    if (asOfYear < year) return 0;
    return halfRound((quota * (12 - firstMonth + 1)) / 12);
  }

  async balancesFor(emp: Employee, year: number, asOf = todayIst()): Promise<LeaveBalance[]> {
    const types = await this.typesFor(emp.companyId);
    const company = emp.company || (await this.ctx.company(emp.companyId));
    const yStart = `${year}-01-01`;
    const yEnd = `${year}-12-31`;
    const [leaves, entries] = await Promise.all([
      this.leaves.createQueryBuilder('l')
        .where('l.employeeId = :id', { id: emp.id })
        .andWhere('l.startDate <= :yEnd AND l.endDate >= :yStart', { yStart, yEnd })
        .getMany(),
      this.ledger.find({ where: { employeeId: emp.id, year } }),
    ]);

    return types.map((t) => {
      let used = 0;
      let pending = 0;
      for (const lv of leaves) {
        if (this.matchType(lv, types)?.id !== t.id) continue;
        const d = this.leaveDays(lv, company);
        if (APPROVED.includes(lv.status)) used += d;
        else if (PENDING.includes(lv.status)) pending += d;
      }
      const mine = entries.filter((e) => e.leaveTypeId === t.id);
      const carriedForward = mine.filter((e) => e.kind === 'carry_forward').reduce((s, e) => s + e.days, 0);
      const adjusted = mine.filter((e) => e.kind !== 'carry_forward').reduce((s, e) => s + e.days, 0);
      const accrued = this.accrued(t, emp, year, asOf);
      return {
        leaveTypeId: t.id,
        code: t.code,
        name: t.name,
        color: t.color,
        paid: t.paid,
        allowNegative: t.allowNegative,
        encashable: t.encashable,
        accrued,
        carriedForward: round2(carriedForward),
        adjusted: round2(adjusted),
        used: round2(used),
        pending: round2(pending),
        available: round2(accrued + carriedForward + adjusted - used - pending),
      };
    });
  }

  async myBalances(user: any, year?: number) {
    const emp = await this.ctx.meOrFail(user);
    return this.balancesFor(emp, year || Number(todayIst().slice(0, 4)));
  }

  async employeeBalances(user: any, employeeId: string, year?: number) {
    const emp = await this.ctx.employee(user, employeeId);
    await this.ctx.assertCanApprove(user, emp);
    return this.balancesFor(emp, year || Number(todayIst().slice(0, 4)));
  }

  /** Everyone's balances for the HR overview table. */
  async allBalances(user: any, year?: number) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    const y = year || Number(todayIst().slice(0, 4));
    const emps = await this.ctx.employees.find({
      where: { companyId, isDeleted: false, status: In(['active', 'Active']) },
      relations: ['user', 'company', 'department'],
      order: { employeeCode: 'ASC' },
    });
    const out: any[] = [];
    for (const e of emps) {
      out.push({
        employeeId: e.id,
        employeeName: employeeName(e),
        employeeCode: e.employeeCode,
        department: e.department?.name || null,
        balances: await this.balancesFor(e, y),
      });
    }
    return out;
  }

  /**
   * Called by LeavesService before saving a new request: resolves the type,
   * works out the days, and refuses requests beyond the balance.
   */
  async prepareLeave(emp: Employee, input: { type?: string; leaveTypeId?: string; startDate: string; endDate: string; halfDay?: boolean }) {
    const types = await this.typesFor(emp.companyId);
    const type = this.resolveType(types, input.leaveTypeId || input.type);
    const company = emp.company || (await this.ctx.company(emp.companyId));
    const halfDay = Boolean(input.halfDay) && input.startDate === input.endDate;
    const days = halfDay ? 0.5 : countWorkingDays(input.startDate, input.endDate, company);
    if (days <= 0) {
      throw new BadRequestException('These dates fall on holidays or weekly offs, so no leave is needed');
    }
    if (type) {
      const year = Number(input.startDate.slice(0, 4));
      const bal = (await this.balancesFor(emp, year)).find((b) => b.leaveTypeId === type.id);
      if (bal && !type.allowNegative && days > bal.available) {
        throw new BadRequestException(
          `Not enough ${type.name} balance: ${bal.available} day(s) available, ${days} requested. Choose Loss of Pay or another type.`,
        );
      }
    }
    return { leaveTypeId: type?.id ?? null, type: type?.name ?? input.type, days, halfDay };
  }

  // ── HR actions on balances ──────────────────────────────────────────────

  async adjust(user: any, dto: LeaveAdjustDto) {
    this.ctx.assertHr(user);
    const emp = await this.ctx.employee(user, dto.employeeId);
    const type = await this.typeInCompany(dto.leaveTypeId, emp.companyId);
    const entry = await this.ledger.save(this.ledger.create({
      companyId: emp.companyId,
      employeeId: emp.id,
      leaveTypeId: type.id,
      year: dto.year || Number(todayIst().slice(0, 4)),
      kind: 'adjustment',
      days: dto.days,
      note: dto.note,
      createdById: user.id,
    }));
    await this.ctx.notifyEmployee(emp, 'Leave balance updated',
      `${dto.days > 0 ? 'Added' : 'Removed'} ${Math.abs(dto.days)} day(s) of ${type.name}: ${dto.note}`,
      { type: 'LEAVE_BALANCE' }, 'push');
    return entry;
  }

  async encash(user: any, dto: LeaveEncashDto) {
    this.ctx.assertHr(user);
    const emp = await this.ctx.employee(user, dto.employeeId);
    const type = await this.typeInCompany(dto.leaveTypeId, emp.companyId);
    if (!type.encashable) throw new BadRequestException(`${type.name} cannot be encashed`);
    const year = dto.year || Number(todayIst().slice(0, 4));
    const bal = (await this.balancesFor(emp, year)).find((b) => b.leaveTypeId === type.id);
    if (!bal || dto.days > bal.available) {
      throw new BadRequestException(`Only ${bal?.available ?? 0} day(s) are available to encash`);
    }
    // Default value: one day's gross pay (monthly salary / 30) per day
    const perDay = (Number(String(emp.salary || '0').replace(/[^\d.]/g, '')) || 0) / 30;
    const amount = dto.amount ?? round2(perDay * dto.days);
    return this.ledger.save(this.ledger.create({
      companyId: emp.companyId,
      employeeId: emp.id,
      leaveTypeId: type.id,
      year,
      kind: 'encashment',
      days: -dto.days,
      amount,
      note: dto.note || `Encashed ${dto.days} day(s)`,
      createdById: user.id,
    }));
  }

  /** Move unused balance into next year, capped per type. Safe to re-run. */
  async carryForward(user: any, dto: CarryForwardDto) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    const types = (await this.typesFor(companyId)).filter((t) => t.carryForwardMax > 0);
    if (!types.length) return { employees: 0, entries: 0, message: 'No leave type allows carry-forward' };
    const emps = await this.ctx.employees.find({
      where: { companyId, isDeleted: false, status: In(['active', 'Active']) },
      relations: ['company'],
    });
    const nextYear = dto.fromYear + 1;
    let entries = 0;
    for (const emp of emps) {
      const balances = await this.balancesFor(emp, dto.fromYear, `${dto.fromYear}-12-31`);
      for (const t of types) {
        await this.ledger.delete({ employeeId: emp.id, leaveTypeId: t.id, year: nextYear, kind: 'carry_forward' });
        const b = balances.find((x) => x.leaveTypeId === t.id);
        // Pending requests are not used yet, so they don't reduce what carries over
        const left = b ? b.available + b.pending : 0;
        const days = Math.min(Math.max(0, left), t.carryForwardMax);
        if (days <= 0) continue;
        await this.ledger.save(this.ledger.create({
          companyId, employeeId: emp.id, leaveTypeId: t.id, year: nextYear,
          kind: 'carry_forward', days, note: `Carried forward from ${dto.fromYear}`, createdById: user.id,
        }));
        entries++;
      }
    }
    return { employees: emps.length, entries, message: `Carried balances from ${dto.fromYear} into ${nextYear}` };
  }

  async ledgerFor(user: any, employeeId: string, year?: number) {
    const emp = employeeId === 'me' ? await this.ctx.meOrFail(user) : await this.ctx.employee(user, employeeId);
    if (employeeId !== 'me') await this.ctx.assertCanApprove(user, emp);
    return this.ledger.find({
      where: { employeeId: emp.id, ...(year ? { year } : {}) },
      order: { createdAt: 'DESC' },
      take: 200,
    });
  }

  private async typeInCompany(id: string, companyId: string) {
    const type = await this.types.findOne({ where: { id, companyId } });
    if (!type) throw new NotFoundException('Leave type not found');
    return type;
  }

  // ── Comp-off ─────────────────────────────────────────────────────────────

  async requestCompOff(user: any, dto: CompOffDto) {
    const emp = await this.ctx.meOrFail(user);
    const workDate = dto.workDate.slice(0, 10);
    if (workDate > todayIst()) throw new BadRequestException('You can only claim comp-off for a day already worked');
    const att = await this.attendance.findOne({ where: { employeeId: emp.id, date: workDate as any } });
    if (!att?.checkInTime) {
      throw new BadRequestException('There is no check-in on that day, so it cannot be claimed as comp-off');
    }
    const company = emp.company || (await this.ctx.company(emp.companyId));
    if (countWorkingDays(workDate, workDate, company) > 0) {
      throw new BadRequestException('That was a regular working day. Comp-off is for work on a holiday or weekly off.');
    }
    if (await this.compOffs.findOne({ where: { employeeId: emp.id, workDate, status: In(['pending', 'approved']) } })) {
      throw new ConflictException('You already claimed comp-off for that day');
    }
    const row = await this.compOffs.save(this.compOffs.create({
      companyId: emp.companyId, employeeId: emp.id, workDate, days: dto.days, reason: dto.reason,
    }));
    const sent = await this.ctx.notifyManagerOf(emp, 'Comp-off request',
      `${employeeName(emp)} asked for ${dto.days} day comp-off for working on ${workDate}.`, { type: 'COMP_OFF', id: row.id });
    if (!sent) await this.ctx.notifyHr(emp.companyId, 'Comp-off request',
      `${employeeName(emp)} asked for ${dto.days} day comp-off for working on ${workDate}.`, { type: 'COMP_OFF', id: row.id });
    return row;
  }

  async myCompOffs(user: any) {
    const emp = await this.ctx.meOrFail(user);
    return this.compOffs.find({ where: { employeeId: emp.id }, order: { createdAt: 'DESC' } });
  }

  async decideCompOff(user: any, id: string, dto: DecisionDto) {
    const row = await this.compOffs.findOne({ where: { id }, relations: ['employee', 'employee.user'] });
    if (!row) throw new NotFoundException('Comp-off request not found');
    await this.ctx.assertCanApprove(user, row.employee);
    if (row.status !== 'pending') throw new BadRequestException('This request was already decided');
    row.status = dto.decision === 'approve' ? 'approved' : 'rejected';
    row.reviewedById = user.id;
    row.reviewedByName = this.ctx.actorName(user);
    row.reviewedAt = new Date();
    row.reviewNote = dto.note || null;
    await this.compOffs.save(row);
    if (row.status === 'approved') {
      const types = await this.typesFor(row.companyId);
      let type = types.find((t) => t.isCompOff);
      if (!type) {
        type = await this.types.save(this.types.create({ ...STANDARD_TYPES[3], companyId: row.companyId, code: 'CO' }));
      }
      await this.ledger.save(this.ledger.create({
        companyId: row.companyId, employeeId: row.employeeId, leaveTypeId: type.id,
        year: Number(row.workDate.slice(0, 4)), kind: 'comp_off', days: row.days,
        note: `Worked on ${row.workDate}`, createdById: user.id, sourceId: row.id,
      }));
    }
    await this.ctx.notifyEmployee(row.employee, `Comp-off ${row.status}`,
      `Your comp-off claim for ${row.workDate} was ${row.status}${dto.note ? `: ${dto.note}` : ''}.`, { type: 'COMP_OFF' }, 'push');
    return row;
  }
}
