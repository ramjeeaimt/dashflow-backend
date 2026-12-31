import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { OnEvent } from '@nestjs/event-emitter';
import { In, IsNull, Not, Repository } from 'typeorm';
import { Employee } from '../employees/employee.entity';
import { Department } from '../departments/department.entity';
import { Designation } from '../designations/designation.entity';
import {
  AssetAssignment,
  CompanyAsset,
  EmployeeHistory,
  EmployeeOnboarding,
  EmployeePrivateDetails,
  PerformanceReview,
  PromotionRequest,
  SalaryStructure,
} from './hr.entities';
import { HrContext, dateOnly, employeeName, todayIst } from './hr.common';
import { isCompanyAdmin } from '../../common/platform';
import {
  AssetAssignDto,
  AssetDto,
  AssetReturnDto,
  CareerEventDto,
  ChecklistAddDto,
  ChecklistToggleDto,
  EmploymentDto,
  PrivateDetailsDto,
  StartOnboardingDto,
} from './hr.dto';

const ONBOARDING_CHECKLIST: Array<{ key: string; label: string; owner: string }> = [
  { key: 'offer_letter', label: 'Offer / appointment letter issued and signed', owner: 'hr' },
  { key: 'personal_details', label: 'Personal, ID and bank details filled in', owner: 'employee' },
  { key: 'documents_uploaded', label: 'ID proof, education and past-employment documents shared', owner: 'employee' },
  { key: 'policies_read', label: 'Company policies read and accepted', owner: 'employee' },
  { key: 'salary_setup', label: 'Salary structure and payroll set up', owner: 'hr' },
  { key: 'assets_issued', label: 'Laptop, ID card and other assets issued', owner: 'it' },
  { key: 'accounts_created', label: 'Email and tool accounts created', owner: 'it' },
  { key: 'team_intro', label: 'Buddy assigned, team introduction and first-week plan', owner: 'manager' },
];

const addMonths = (iso: string, months: number) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
};

@Injectable()
export class PeopleService {
  private readonly logger = new Logger(PeopleService.name);

  constructor(
    private readonly ctx: HrContext,
    @InjectRepository(EmployeePrivateDetails) private readonly details: Repository<EmployeePrivateDetails>,
    @InjectRepository(EmployeeHistory) private readonly history: Repository<EmployeeHistory>,
    @InjectRepository(EmployeeOnboarding) private readonly onboardings: Repository<EmployeeOnboarding>,
    @InjectRepository(CompanyAsset) private readonly assets: Repository<CompanyAsset>,
    @InjectRepository(AssetAssignment) private readonly assignments: Repository<AssetAssignment>,
    @InjectRepository(SalaryStructure) private readonly structures: Repository<SalaryStructure>,
    @InjectRepository(Department) private readonly departments: Repository<Department>,
    @InjectRepository(Designation) private readonly designations: Repository<Designation>,
    @InjectRepository(PromotionRequest) private readonly promotions: Repository<PromotionRequest>,
    @InjectRepository(PerformanceReview) private readonly reviews: Repository<PerformanceReview>,
  ) {}

  // ── Private details ─────────────────────────────────────────────────────

  private async target(user: any, employeeId: string) {
    if (employeeId === 'me') return this.ctx.meOrFail(user);
    this.ctx.assertHr(user);
    return this.ctx.employee(user, employeeId);
  }

  async getDetails(user: any, employeeId: string) {
    const emp = await this.target(user, employeeId);
    const row = await this.details.findOne({ where: { employeeId: emp.id } });
    return row || { employeeId: emp.id, education: [], experience: [] };
  }

  async saveDetails(user: any, employeeId: string, dto: PrivateDetailsDto) {
    const emp = await this.target(user, employeeId);
    const existing = await this.details.findOne({ where: { employeeId: emp.id } });
    const clean: any = {};
    for (const [k, v] of Object.entries(dto)) clean[k] = typeof v === 'string' ? (v.trim() || null) : v;
    const row = await this.details.save({ ...(existing || {}), ...clean, employeeId: emp.id, companyId: emp.companyId });
    // Payroll pays into these. A change by the employee is flagged to HR (so a
    // change from a taken-over login is caught); a change by HR is told to the employee.
    const payFields = ['bankAccountNumber', 'bankIfsc', 'bankName', 'bankAccountHolder', 'pan'];
    const changed = payFields.filter((k) => clean[k] !== undefined && (clean[k] || null) !== ((existing as any)?.[k] || null));
    const hadDetails = existing && payFields.some((k) => (existing as any)[k]);
    if (changed.length && hadDetails) {
      const what = changed.some((k) => k.startsWith('bank')) ? 'bank details' : 'PAN';
      if (emp.userId === user?.id) {
        await this.ctx.notifyHr(emp.companyId, 'Bank details changed',
          `${employeeName(emp)} changed their ${what}. Check them before the next payroll.`,
          { type: 'BANK_DETAILS_CHANGED', employeeId: emp.id });
      } else {
        await this.ctx.notifyEmployee(emp, 'Your bank details changed',
          `${this.ctx.actorName(user)} updated your ${what}. If this looks wrong, tell HR.`,
          { type: 'BANK_DETAILS_CHANGED' }, 'both');
      }
    }
    // Filling in ID and bank details finishes that onboarding step
    if (row.pan && row.bankAccountNumber && row.bankIfsc) {
      await this.tickOnboarding(emp.id, 'personal_details', employeeName(emp));
    }
    return row;
  }

  /** Bank details for many employees at once (bank transfer file). */
  async bankDetailsFor(employeeIds: string[]) {
    if (!employeeIds.length) return new Map<string, EmployeePrivateDetails>();
    const rows = await this.details.find({ where: { employeeId: In(employeeIds) } });
    return new Map(rows.map((r) => [r.employeeId, r]));
  }

  // ── Employment: manager, probation ──────────────────────────────────────

  async updateEmployment(user: any, employeeId: string, dto: EmploymentDto) {
    this.ctx.assertHr(user);
    const emp = await this.ctx.employee(user, employeeId);
    const before: any = {};
    const after: any = {};
    if (dto.reportingManagerId !== undefined && dto.reportingManagerId !== emp.reportingManagerId) {
      before.reportingManager = emp.manager || null;
      if (dto.reportingManagerId) {
        if (dto.reportingManagerId === emp.id) throw new BadRequestException('Someone cannot report to themselves');
        const mgr = await this.ctx.employee(user, dto.reportingManagerId);
        // Walk up from the new manager: reaching this employee would make a loop
        let cursor: Employee | null = mgr;
        for (let i = 0; cursor?.reportingManagerId && i < 50; i++) {
          if (cursor.reportingManagerId === emp.id) {
            throw new BadRequestException(`${employeeName(mgr)} already reports (directly or indirectly) to ${employeeName(emp)}`);
          }
          cursor = await this.ctx.employees.findOne({ where: { id: cursor.reportingManagerId } });
        }
        after.reportingManager = employeeName(mgr);
        emp.manager = employeeName(mgr);
      } else {
        after.reportingManager = null;
        emp.manager = null as any;
      }
      emp.reportingManagerId = dto.reportingManagerId || null;
    }
    for (const key of ['probationEndDate', 'confirmationDate', 'confirmationStatus'] as const) {
      if (dto[key] !== undefined) emp[key] = (dto[key] as any) || null;
    }
    await this.ctx.employees.save(emp);
    if (Object.keys(after).length) {
      await this.history.save(this.history.create({
        companyId: emp.companyId, employeeId: emp.id, type: 'manager_change',
        effectiveDate: todayIst(), before, after, createdByName: this.ctx.actorName(user),
      }));
      // Open reviews move to the new manager.
      await this.reviews.update(
        { employeeId: emp.id, status: Not('completed') },
        { reviewerEmployeeId: emp.reportingManagerId || null },
      );
      const tellEmployee = emp.userId !== user?.id;
      if (emp.reportingManagerId) {
        if (tellEmployee) await this.ctx.notifyEmployee(emp, 'Your reporting manager changed',
          `You now report to ${after.reportingManager}.`, { type: 'MANAGER_CHANGE' }, 'push');
        const mgr = await this.ctx.employees.findOne({ where: { id: emp.reportingManagerId } });
        if (mgr?.userId && mgr.userId !== user?.id) {
          await this.ctx.notifyUsers(emp.companyId, [mgr.userId], 'New team member',
            `${employeeName(emp)} now reports to you.`, { type: 'MANAGER_CHANGE', employeeId: emp.id }, 'push');
        }
      } else if (tellEmployee) {
        await this.ctx.notifyEmployee(emp, 'Your reporting manager changed',
          'You no longer have a reporting manager on record.', { type: 'MANAGER_CHANGE' }, 'push');
      }
    }
    return this.employmentView(emp);
  }

  private employmentView(emp: Employee) {
    return {
      id: emp.id,
      reportingManagerId: emp.reportingManagerId || null,
      manager: emp.manager || null,
      probationEndDate: dateOnly(emp.probationEndDate),
      confirmationDate: dateOnly(emp.confirmationDate),
      confirmationStatus: emp.confirmationStatus || null,
      shiftId: emp.shiftId || null,
    };
  }

  async getEmployment(user: any, employeeId: string) {
    const emp = employeeId === 'me' ? await this.ctx.meOrFail(user) : await this.ctx.employee(user, employeeId);
    if (employeeId !== 'me') this.ctx.assertHr(user);
    return this.employmentView(emp);
  }

  // ── Career history ──────────────────────────────────────────────────────

  async listHistory(user: any, employeeId: string) {
    const emp = await this.target(user, employeeId);
    return this.history.find({ where: { employeeId: emp.id }, order: { effectiveDate: 'DESC', createdAt: 'DESC' } });
  }

  async addCareerEvent(user: any, employeeId: string, dto: CareerEventDto) {
    this.ctx.assertHr(user);
    const emp = await this.ctx.employee(user, employeeId);
    // With CEO/Founder approval on, pay and designation changes become a
    // pending request instead of applying straight away.
    if (
      (dto.type === 'salary_revision' || dto.type === 'promotion') &&
      !(await this.mayDecidePromotions(user, emp.companyId)) &&
      (await this.ctx.settings(emp.companyId)).promotionRequiresApproval
    ) {
      if (dto.type === 'salary_revision' && dto.newSalary == null) throw new BadRequestException('Give the new monthly salary');
      if (dto.type === 'promotion' && !dto.designationId) throw new BadRequestException('Choose the new designation');
      const request = await this.submitPromotionRequest(user, {
        employeeId: emp.id,
        revisedSalary: dto.newSalary != null ? String(dto.newSalary) : undefined,
        newDesignationId: dto.type === 'promotion' ? dto.designationId : undefined,
        effectiveDate: dto.effectiveDate?.slice(0, 10),
      });
      return { pendingApproval: true, message: 'Sent for CEO / Founder approval.', request };
    }
    const before: any = {};
    const after: any = {};
    const salaryNow = Number(String(emp.salary || '0').replace(/[^\d.]/g, '')) || 0;

    const setSalary = async (value: number) => {
      before.salary = salaryNow;
      after.salary = value;
      emp.salary = String(value);
      const structure = await this.structures.findOne({ where: { employeeId: emp.id } });
      if (structure) {
        structure.monthlyGross = value;
        structure.effectiveFrom = dto.effectiveDate.slice(0, 10);
        await this.structures.save(structure);
      }
    };

    switch (dto.type) {
      case 'salary_revision':
        if (dto.newSalary == null) throw new BadRequestException('Give the new monthly salary');
        await setSalary(dto.newSalary);
        if (salaryNow > 0) after.changePercent = Math.round(((dto.newSalary - salaryNow) / salaryNow) * 1000) / 10;
        break;
      case 'promotion': {
        if (!dto.designationId) throw new BadRequestException('Choose the new designation');
        const des = await this.designations.findOne({ where: { id: dto.designationId } });
        if (!des || (des.companyId && des.companyId !== emp.companyId)) throw new NotFoundException('Designation not found');
        before.designation = emp.designation?.name || null;
        after.designation = des.name;
        emp.designationId = des.id;
        emp.designation = des;
        if (dto.newSalary != null) await setSalary(dto.newSalary);
        break;
      }
      case 'transfer': {
        if (!dto.departmentId && !dto.branch) throw new BadRequestException('Choose the new department or branch');
        if (dto.departmentId) {
          const dep = await this.departments.findOne({ where: { id: dto.departmentId } });
          if (!dep || (dep.companyId && dep.companyId !== emp.companyId)) throw new NotFoundException('Department not found');
          before.department = emp.department?.name || null;
          after.department = dep.name;
          emp.departmentId = dep.id;
          emp.department = dep;
        }
        if (dto.branch) {
          before.branch = emp.branch || null;
          after.branch = dto.branch;
          emp.branch = dto.branch;
        }
        break;
      }
      case 'confirmation':
        before.confirmationStatus = emp.confirmationStatus || 'probation';
        after.confirmationStatus = 'confirmed';
        emp.confirmationStatus = 'confirmed';
        emp.confirmationDate = dto.effectiveDate.slice(0, 10);
        break;
      case 'probation_extension':
        if (!dto.probationEndDate) throw new BadRequestException('Give the new probation end date');
        before.probationEndDate = dateOnly(emp.probationEndDate);
        after.probationEndDate = dto.probationEndDate.slice(0, 10);
        emp.probationEndDate = dto.probationEndDate.slice(0, 10);
        emp.confirmationStatus = 'extended';
        break;
    }
    await this.ctx.employees.save(emp);
    const row = await this.history.save(this.history.create({
      companyId: emp.companyId, employeeId: emp.id, type: dto.type,
      effectiveDate: dto.effectiveDate.slice(0, 10), before, after,
      note: dto.note || null, createdByName: this.ctx.actorName(user),
    }));
    const labels: Record<string, string> = {
      salary_revision: 'Your salary has been revised',
      promotion: 'Congratulations on your promotion',
      transfer: 'You have been transferred',
      confirmation: 'Your employment is confirmed',
      probation_extension: 'Your probation has been extended',
    };
    await this.ctx.notifyEmployee(emp, labels[dto.type], `Effective ${row.effectiveDate}. See My HR Profile for details.`, { type: 'CAREER_EVENT', id: row.id });
    return row;
  }

  // ── Promotion & Salary Revision Approval Queue ─────────────────────────

  /** HR and CEO/Founder see the company's queue; anyone else only their own approved rows. */
  async listPromotionRequests(user: any, employeeId?: string, status?: string) {
    const companyId = this.ctx.companyId(user);
    const where: any = { companyId };
    if (this.ctx.isHr(user) || this.ctx.isCeoOrFounder(user)) {
      if (employeeId) where.employeeId = employeeId;
      if (status) where.status = status;
    } else {
      const me = await this.ctx.me(user);
      if (!me) return [];
      where.employeeId = me.id;
      where.status = 'approved';
    }
    return this.promotions.find({ where, order: { createdAt: 'DESC' } });
  }

  async submitPromotionRequest(
    user: any,
    body: { employeeId: string; revisedSalary?: string; newDesignationId?: string; effectiveDate?: string },
  ) {
    this.ctx.assertHr(user);
    const emp = await this.ctx.employee(user, body.employeeId);
    if (!body.revisedSalary && !body.newDesignationId) {
      throw new BadRequestException('Please provide a revised salary or new designation.');
    }
    let newDesig: Designation | null = null;
    if (body.newDesignationId) {
      newDesig = await this.designations.findOne({ where: { id: body.newDesignationId } });
      if (!newDesig || (newDesig.companyId && newDesig.companyId !== emp.companyId)) {
        throw new NotFoundException('Designation not found');
      }
    }
    const row = await this.promotions.save(
      this.promotions.create({
        companyId: emp.companyId,
        employeeId: emp.id,
        employeeName: employeeName(emp),
        employeeEmail: emp.user?.email || null,
        requestedByUserId: user?.id || null,
        requestedByName: this.ctx.actorName(user),
        previousSalary: emp.salary || null,
        revisedSalary: body.revisedSalary ? String(body.revisedSalary) : emp.salary || null,
        previousDesignationId: emp.designationId || null,
        previousDesignationName: emp.designation?.name || null,
        newDesignationId: newDesig?.id || emp.designationId || null,
        newDesignationName: newDesig?.name || emp.designation?.name || null,
        effectiveDate: dateOnly(body.effectiveDate) || todayIst(),
        status: 'pending',
      }),
    );
    // Salary figures stay out of the message: it reaches every admin's phone.
    await this.ctx.notifyHr(emp.companyId, 'Promotion request waiting',
      `${this.ctx.actorName(user)} sent a promotion / salary revision request for ${employeeName(emp)}.`,
      { type: 'PROMOTION_REQUEST', id: row.id });
    return row;
  }

  /**
   * CEO / Founder decide promotions and pay changes. A company admin may too
   * while the company's "admin bypasses promotion approval" setting is on.
   */
  /** CEO/Founder, or a company admin when the company allows it. */
  async mayDecidePromotions(user: any, companyId: string | null | undefined) {
    if (this.ctx.isCeoOrFounder(user)) return true;
    if (!companyId || !isCompanyAdmin(user)) return false;
    return !!(await this.ctx.settings(companyId)).adminBypassesPromotionApproval;
  }

  /** Tell whoever raised a promotion request how it was decided. */
  private async tellRequester(row: { companyId: string; requestedByUserId?: string | null; employeeName?: string | null; id: string }, status: string, user: any) {
    if (!row.requestedByUserId || row.requestedByUserId === user?.id) return;
    await this.ctx.notifyUsers(row.companyId, [row.requestedByUserId], `Promotion request ${status}`,
      `${this.ctx.actorName(user)} ${status} the request for ${row.employeeName || 'the employee'}.`,
      { type: 'PROMOTION_REQUEST', id: row.id }, 'push');
  }

  async approvePromotionRequest(user: any, requestId: string, reviewNote?: string) {
    if (!(await this.mayDecidePromotions(user, this.ctx.companyId(user)))) {
      throw new ForbiddenException('Only CEO or Founder can approve promotions and salary revisions.');
    }
    const companyId = this.ctx.companyId(user);
    const reqRow = await this.promotions.findOne({ where: { id: requestId, companyId } });
    if (!reqRow) throw new NotFoundException('Promotion request not found');
    if (reqRow.status !== 'pending') {
      throw new BadRequestException(`Request is already ${reqRow.status}`);
    }
    const emp = await this.ctx.employee(user, reqRow.employeeId);
    if (emp.userId && emp.userId === user?.id && !this.ctx.isSuperAdmin(user)) {
      throw new ForbiddenException('You cannot approve your own promotion or salary revision.');
    }
    const salaryNow = Number(String(emp.salary || '0').replace(/[^\d.]/g, '')) || 0;
    const before: any = {};
    const after: any = {};
    if (reqRow.newDesignationId && reqRow.newDesignationId !== emp.designationId) {
      const des = await this.designations.findOne({ where: { id: reqRow.newDesignationId } });
      if (!des || (des.companyId && des.companyId !== emp.companyId)) throw new NotFoundException('Designation not found');
      before.designation = emp.designation?.name || null;
      after.designation = des.name;
      // Both: the loaded relation would otherwise be saved back over the new id.
      emp.designationId = des.id;
      emp.designation = des;
    }
    const newSalary = reqRow.revisedSalary ? Number(String(reqRow.revisedSalary).replace(/[^\d.]/g, '')) : null;
    if (newSalary != null && Number.isFinite(newSalary) && newSalary !== salaryNow) {
      before.salary = salaryNow;
      after.salary = newSalary;
      if (salaryNow > 0) after.changePercent = Math.round(((newSalary - salaryNow) / salaryNow) * 1000) / 10;
      emp.salary = String(reqRow.revisedSalary);
    }
    await this.ctx.employees.update({ id: emp.id }, { designationId: emp.designationId, salary: emp.salary } as any);
    await this.recordPayChange(emp, before, after, dateOnly(reqRow.effectiveDate) || todayIst(), this.ctx.actorName(user), reviewNote || null);
    reqRow.status = 'approved';
    reqRow.reviewedByUserId = user?.id || null;
    reqRow.reviewedByName = this.ctx.actorName(user);
    reqRow.reviewedAt = new Date();
    reqRow.reviewNote = reviewNote || null;
    await this.promotions.save(reqRow);
    await this.tellRequester(reqRow, 'approved', user);
    return { request: reqRow, employee: emp };
  }

  async rejectPromotionRequest(user: any, requestId: string, reviewNote?: string) {
    if (!(await this.mayDecidePromotions(user, this.ctx.companyId(user)))) {
      throw new ForbiddenException('Only CEO or Founder can reject promotions and salary revisions.');
    }
    const companyId = this.ctx.companyId(user);
    const reqRow = await this.promotions.findOne({ where: { id: requestId, companyId } });
    if (!reqRow) throw new NotFoundException('Promotion request not found');
    if (reqRow.status !== 'pending') {
      throw new BadRequestException(`Request is already ${reqRow.status}`);
    }
    reqRow.status = 'rejected';
    reqRow.reviewedByUserId = user?.id || null;
    reqRow.reviewedByName = this.ctx.actorName(user);
    reqRow.reviewedAt = new Date();
    reqRow.reviewNote = reviewNote || null;
    const saved = await this.promotions.save(reqRow);
    await this.tellRequester(saved, 'rejected', user);
    return saved;
  }

  /**
   * After a salary or designation change: the salary structure follows the new
   * pay (statutory payroll reads it), a career-history row is written and the
   * employee is told (no amounts in the message).
   */
  private async recordPayChange(emp: Employee, before: any, after: any, effectiveDate: string, byName: string, note: string | null) {
    if (!Object.keys(after).length) return null;
    if (after.salary != null) {
      const structure = await this.structures.findOne({ where: { employeeId: emp.id } });
      if (structure) {
        structure.monthlyGross = Number(after.salary);
        structure.effectiveFrom = effectiveDate;
        await this.structures.save(structure);
      }
    }
    const type = after.designation ? 'promotion' : 'salary_revision';
    const row = await this.history.save(this.history.create({
      companyId: emp.companyId, employeeId: emp.id, type,
      effectiveDate, before, after, note, createdByName: byName,
    }));
    await this.ctx.notifyEmployee(emp,
      type === 'promotion' ? 'Congratulations on your promotion' : 'Your salary has been revised',
      `Effective ${effectiveDate}. See My HR Profile for details.`,
      { type: 'CAREER_EVENT', id: row.id }, 'push');
    return row;
  }

  /** A direct edit of salary or designation on the employee screen (PUT /employees/:id). */
  @OnEvent('employee.pay.changed', { async: true })
  async onPayChanged(payload: { employeeId: string; before: any; after: any; byName?: string; actorUserId?: string }) {
    try {
      const emp = await this.ctx.employees.findOne({ where: { id: payload.employeeId }, relations: ['user'] });
      if (!emp) return;
      const after = { ...(payload.after || {}) };
      const before = { ...(payload.before || {}) };
      if (after.salary != null && Number(before.salary) > 0) {
        after.changePercent = Math.round(((Number(after.salary) - Number(before.salary)) / Number(before.salary)) * 1000) / 10;
      }
      // The person who made the change is not told about it.
      const target = payload.actorUserId && emp.userId === payload.actorUserId ? { ...emp, userId: null } as any : emp;
      await this.recordPayChange(target, before, after, todayIst(), payload.byName || 'HR', null);
    } catch (err) {
      this.logger.warn(`Could not record the pay change: ${err?.message}`);
    }
  }

  // ── Onboarding ──────────────────────────────────────────────────────────

  @OnEvent('employee.created', { async: true })
  async onEmployeeCreated(payload: { employeeId: string }) {
    try {
      const emp = await this.ctx.employees.findOne({ where: { id: payload.employeeId }, relations: ['company'] });
      if (emp) await this.createOnboarding(emp, {});
    } catch (err) {
      this.logger.warn(`Could not start onboarding automatically: ${err?.message}`);
    }
  }

  private async createOnboarding(emp: Employee, opts: { joiningDate?: string; buddyEmployeeId?: string; notes?: string }) {
    const open = await this.onboardings.findOne({ where: { employeeId: emp.id, status: Not('cancelled') } });
    if (open) return open;
    const settings = await this.ctx.settings(emp.companyId);
    const joining = opts.joiningDate?.slice(0, 10) || dateOnly(emp.hireDate) || todayIst();
    if (!emp.probationEndDate && settings.probationMonths > 0) {
      emp.probationEndDate = addMonths(joining, settings.probationMonths);
      emp.confirmationStatus = emp.confirmationStatus || 'probation';
      // Only these two columns: a full save could overwrite changes made meanwhile
      await this.ctx.employees.update(
        { id: emp.id },
        { probationEndDate: emp.probationEndDate, confirmationStatus: emp.confirmationStatus } as any,
      );
    }
    return this.onboardings.save(this.onboardings.create({
      companyId: emp.companyId,
      employeeId: emp.id,
      status: 'pending',
      joiningDate: joining,
      buddyEmployeeId: opts.buddyEmployeeId || null,
      notes: opts.notes || null,
      checklist: ONBOARDING_CHECKLIST.map((i) => ({ ...i, done: false, doneAt: null, doneByName: null })),
    }));
  }

  async startOnboarding(user: any, dto: StartOnboardingDto) {
    this.ctx.assertHr(user);
    const emp = await this.ctx.employee(user, dto.employeeId);
    const open = await this.onboardings.findOne({ where: { employeeId: emp.id, status: In(['pending', 'in_progress']) } });
    if (open) throw new ConflictException('Onboarding is already in progress for this employee');
    const row = await this.createOnboarding(emp, dto);
    await this.ctx.notifyEmployee(emp, 'Welcome aboard!', 'Your onboarding checklist is ready. Open My Onboarding to finish your steps.', { type: 'ONBOARDING', id: row.id });
    return row;
  }

  async listOnboardings(user: any, status?: string) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    const rows = await this.onboardings.find({
      where: { companyId, ...(status ? { status } : { status: Not('cancelled') }) },
      relations: ['employee', 'employee.user', 'employee.department', 'employee.designation'],
      order: { createdAt: 'DESC' },
      take: 300,
    });
    return rows.map((r) => this.onboardingView(r));
  }

  private onboardingView(r: EmployeeOnboarding) {
    const done = (r.checklist || []).filter((i) => i.done).length;
    return {
      ...r,
      employee: undefined,
      employeeName: employeeName(r.employee),
      employeeCode: r.employee?.employeeCode,
      department: r.employee?.department?.name || null,
      designation: r.employee?.designation?.name || null,
      progress: { done, total: (r.checklist || []).length },
    };
  }

  async myOnboarding(user: any) {
    const emp = await this.ctx.meOrFail(user);
    const row = await this.onboardings.findOne({
      where: { employeeId: emp.id, status: Not('cancelled') },
      relations: ['employee', 'employee.user'],
      order: { createdAt: 'DESC' },
    });
    if (!row) return null;
    const buddy = row.buddyEmployeeId
      ? await this.ctx.employees.findOne({ where: { id: row.buddyEmployeeId }, relations: ['user'] })
      : null;
    return { ...this.onboardingView(row), buddyName: buddy ? employeeName(buddy) : null };
  }

  private async tickOnboarding(employeeId: string, key: string, byName: string) {
    const row = await this.onboardings.findOne({ where: { employeeId, status: In(['pending', 'in_progress']) } });
    if (!row) return;
    const item = row.checklist.find((i) => i.key === key);
    if (!item || item.done) return;
    Object.assign(item, { done: true, doneAt: new Date().toISOString(), doneByName: byName });
    row.status = 'in_progress';
    row.checklist = [...row.checklist];
    await this.onboardings.save(row);
  }

  async toggleChecklist(user: any, id: string, dto: ChecklistToggleDto) {
    const row = await this.onboardings.findOne({ where: { id }, relations: ['employee', 'employee.user'] });
    if (!row) throw new NotFoundException('Onboarding not found');
    this.ctx.assertSameCompany(user, row.companyId);
    const isHr = this.ctx.isHr(user);
    const item = row.checklist.find((i) => i.key === dto.key);
    if (!item) throw new NotFoundException('Checklist item not found');
    if (!isHr) {
      const me = await this.ctx.meOrFail(user);
      const ownStep = me.id === row.employeeId && item.owner === 'employee';
      const managerStep = item.owner === 'manager' && row.employee.reportingManagerId === me.id;
      if (!ownStep && !managerStep) throw new BadRequestException('HR completes this step');
    }
    if (!['pending', 'in_progress'].includes(row.status)) throw new BadRequestException('This onboarding is closed');
    Object.assign(item, dto.done
      ? { done: true, doneAt: new Date().toISOString(), doneByName: this.ctx.actorName(user) }
      : { done: false, doneAt: null, doneByName: null });
    row.checklist = [...row.checklist];
    row.status = 'in_progress';
    return this.onboardingView(await this.onboardings.save(row) as any);
  }

  async addChecklistItem(user: any, id: string, dto: ChecklistAddDto) {
    this.ctx.assertHr(user);
    const row = await this.onboardings.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Onboarding not found');
    this.ctx.assertSameCompany(user, row.companyId);
    row.checklist = [...row.checklist, { key: `custom_${Date.now().toString(36)}`, label: dto.label, owner: dto.owner, done: false, doneAt: null, doneByName: null }];
    return this.onboardings.save(row);
  }

  async completeOnboarding(user: any, id: string, cancel = false) {
    this.ctx.assertHr(user);
    const row = await this.onboardings.findOne({ where: { id }, relations: ['employee', 'employee.user'] });
    if (!row) throw new NotFoundException('Onboarding not found');
    this.ctx.assertSameCompany(user, row.companyId);
    if (!cancel) {
      const open = row.checklist.filter((i) => !i.done);
      if (open.length) throw new BadRequestException(`${open.length} step(s) are still open`);
    }
    row.status = cancel ? 'cancelled' : 'completed';
    row.completedAt = cancel ? null : new Date();
    await this.onboardings.save(row);
    if (!cancel) await this.ctx.notifyEmployee(row.employee, 'Onboarding complete', 'All your joining steps are done. Welcome to the team!', { type: 'ONBOARDING' }, 'push');
    return row;
  }

  // ── Assets ──────────────────────────────────────────────────────────────

  async listAssets(user: any, q: { status?: string; employeeId?: string; search?: string }) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    const qb = this.assets.createQueryBuilder('a')
      .leftJoinAndSelect('a.assignedEmployee', 'e')
      .leftJoinAndSelect('e.user', 'u')
      .where('a.companyId = :companyId', { companyId })
      .orderBy('a.createdAt', 'DESC');
    if (q.status) qb.andWhere('a.status = :status', { status: q.status });
    if (q.employeeId) qb.andWhere('a.assignedEmployeeId = :eid', { eid: q.employeeId });
    if (q.search) qb.andWhere('(a.name ILIKE :s OR a.assetTag ILIKE :s OR a.serialNumber ILIKE :s)', { s: `%${q.search}%` });
    const rows = await qb.take(1000).getMany();
    return rows.map((a) => ({ ...a, assignedEmployee: undefined, assignedTo: a.assignedEmployee ? employeeName(a.assignedEmployee) : null }));
  }

  async saveAsset(user: any, dto: AssetDto, id?: string) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    if (dto.assetTag) {
      const clash = await this.assets.findOne({ where: { companyId, assetTag: dto.assetTag } });
      if (clash && clash.id !== id) throw new ConflictException(`Asset tag ${dto.assetTag} is already used`);
    }
    if (id) {
      const row = await this.assets.findOne({ where: { id } });
      if (!row) throw new NotFoundException('Asset not found');
      this.ctx.assertSameCompany(user, row.companyId);
      // Status "assigned" only changes through assign / return
      if (row.status === 'assigned' && dto.status) delete dto.status;
      return this.assets.save(Object.assign(row, dto));
    }
    return this.assets.save(this.assets.create({ ...dto, companyId, status: dto.status || 'available' }));
  }

  async deleteAsset(user: any, id: string) {
    this.ctx.assertHr(user);
    const row = await this.assets.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Asset not found');
    this.ctx.assertSameCompany(user, row.companyId);
    if (row.status === 'assigned') throw new BadRequestException('Take the asset back before deleting it');
    // An asset that was ever issued is retired, not deleted, so who had it stays on record.
    if (await this.assignments.count({ where: { assetId: id } })) {
      row.status = 'retired';
      await this.assets.save(row);
      return { deleted: false, retired: true };
    }
    await this.assets.remove(row);
    return { deleted: true };
  }

  async assignAsset(user: any, id: string, dto: AssetAssignDto) {
    this.ctx.assertHr(user);
    const row = await this.assets.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Asset not found');
    this.ctx.assertSameCompany(user, row.companyId);
    if (row.status !== 'available') throw new BadRequestException(`This asset is ${row.status}, not available`);
    const emp = await this.ctx.employee(user, dto.employeeId);
    const now = new Date();
    Object.assign(row, { status: 'assigned', assignedEmployeeId: emp.id, assignedAt: now });
    await this.assets.save(row);
    await this.assignments.save(this.assignments.create({
      companyId: row.companyId, employeeId: emp.id, assetId: row.id, assignedAt: now, note: dto.note || null,
    }));
    await this.tickOnboarding(emp.id, 'assets_issued', this.ctx.actorName(user));
    await this.ctx.notifyEmployee(emp, 'Asset issued to you', `${row.name}${row.assetTag ? ` (${row.assetTag})` : ''} is now assigned to you.`, { type: 'ASSET' }, 'push');
    return row;
  }

  async returnAsset(user: any, id: string, dto: AssetReturnDto) {
    this.ctx.assertHr(user);
    const row = await this.assets.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Asset not found');
    this.ctx.assertSameCompany(user, row.companyId);
    if (row.status !== 'assigned') throw new BadRequestException('This asset is not assigned to anyone');
    const open = await this.assignments.findOne({ where: { assetId: id, returnedAt: IsNull() }, order: { assignedAt: 'DESC' } });
    if (open) {
      Object.assign(open, { returnedAt: new Date(), returnCondition: dto.condition, note: [open.note, dto.note].filter(Boolean).join(' | ') || null });
      await this.assignments.save(open);
    }
    Object.assign(row, {
      status: dto.condition === 'lost' ? 'lost' : dto.condition === 'damaged' ? 'maintenance' : 'available',
      condition: dto.condition === 'lost' ? row.condition : dto.condition,
      assignedEmployeeId: null,
      assignedAt: null,
    });
    return this.assets.save(row);
  }

  async assetHistory(user: any, id: string) {
    this.ctx.assertHr(user);
    const row = await this.assets.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Asset not found');
    this.ctx.assertSameCompany(user, row.companyId);
    const list = await this.assignments.find({ where: { assetId: id }, relations: ['employee', 'employee.user'], order: { assignedAt: 'DESC' } });
    return list.map((a) => ({ ...a, employee: undefined, employeeName: employeeName(a.employee) }));
  }

  async employeeAssets(user: any, employeeId: string) {
    const emp = employeeId === 'me' ? await this.ctx.meOrFail(user) : await this.ctx.employee(user, employeeId);
    if (employeeId !== 'me') this.ctx.assertHr(user);
    return this.assets.find({ where: { assignedEmployeeId: emp.id }, order: { assignedAt: 'DESC' } });
  }
}
