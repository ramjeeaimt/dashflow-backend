import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Not, Repository } from 'typeorm';
import { Employee } from '../employees/employee.entity';
import { User } from '../users/user.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { evictAuthUser } from '../auth/jwt.strategy';
import { isAdminRole, isCompanyAdmin, isPlatformAdmin } from '../../common/platform';
import { CompanyAsset, EmployeeOnboarding, PerformanceReview } from '../hr/hr.entities';
import { LeavePolicyService } from '../hr/leave-policy.service';
import { Leave } from '../leaves/leave.entity';
import {
  EmployeeExit,
  ExitChecklistItem,
  ExitSettlement,
  OPEN_EXIT_STATUSES,
} from './employee-exit.entity';
import {
  ApproveExitDto,
  ChecklistUpdateDto,
  CompleteExitDto,
  DecisionNoteDto,
  InitiateExitDto,
  ResignDto,
  UpdateExitDto,
} from './dto/offboarding.dto';

const DEFAULT_NOTICE_DAYS = 30;

const DEFAULT_CHECKLIST: Array<Pick<ExitChecklistItem, 'key' | 'label'>> = [
  { key: 'knowledge_transfer', label: 'Knowledge transfer & work handover' },
  { key: 'assets_returned', label: 'Company assets returned (laptop, ID card, keys)' },
  { key: 'access_revoked', label: 'Email, system & tool access revoked' },
  { key: 'exit_interview', label: 'Exit interview completed' },
  { key: 'final_settlement', label: 'Full & final settlement paid' },
  { key: 'documents_issued', label: 'Relieving & experience letters issued' },
];


// Exit types after which the employee record is marked "terminated"; every
// other exit marks it "inactive". Both are hidden from default employee lists.
const TERMINATED_TYPES = ['termination', 'absconding'];

const toIsoDate = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (iso: string, days: number) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return toIsoDate(d);
};
// "Today" in IST, matching how the rest of the app treats dates
const todayIst = () => toIsoDate(new Date(Date.now() + 5.5 * 60 * 60 * 1000));

const fullName = (u?: Partial<User> | null) =>
  [u?.firstName, u?.lastName].filter(Boolean).join(' ').trim() || u?.email || 'Someone';

@Injectable()
export class OffboardingService {
  private readonly logger = new Logger(OffboardingService.name);

  constructor(
    @InjectRepository(EmployeeExit)
    private readonly exitRepo: Repository<EmployeeExit>,
    @InjectRepository(Employee)
    private readonly employeeRepo: Repository<Employee>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly notificationsService: NotificationsService,
    @InjectRepository(CompanyAsset)
    private readonly assetRepo: Repository<CompanyAsset>,
    @InjectRepository(PerformanceReview)
    private readonly reviewRepo: Repository<PerformanceReview>,
    @InjectRepository(EmployeeOnboarding)
    private readonly onboardingRepo: Repository<EmployeeOnboarding>,
    private readonly leavePolicy: LeavePolicyService,
    @InjectRepository(Leave)
    private readonly leaveRepo: Repository<Leave>,
  ) {}

  /** Is this login an admin of that company (its own or a global "admin" role)? */
  private async isAdminOf(userId: string | null | undefined, companyId: string) {
    if (!userId) return false;
    const u = await this.userRepo.findOne({ where: { id: userId }, relations: ['roles'] });
    return (u?.roles || []).some(
      (r: any) => (!r.companyId || r.companyId === companyId) && isAdminRole(r, companyId),
    );
  }

  /** Push + email to one login, never to the person who acted. */
  private async notifyUser(companyId: string, userId: string | null | undefined, actorId: string | undefined, title: string, message: string, metadata: any) {
    if (!userId || !companyId || userId === actorId) return;
    try {
      await this.notificationsService.send({
        title, message, type: 'both',
        recipientFilter: 'employees',
        recipientIds: [userId],
        companyId,
        metadata,
      });
    } catch (err) {
      this.logger.warn(`Notification failed: ${err?.message}`);
    }
  }

  /** The leaver's reporting manager's login, if any. */
  private async managerUserId(employee?: Employee | null) {
    if (!employee?.reportingManagerId) return null;
    const mgr = await this.employeeRepo.findOne({ where: { id: employee.reportingManagerId } });
    return mgr?.userId || null;
  }

  /**
   * Suggested leave encashment: encashable days left this year x one day's
   * pay (monthly salary / 30). HR can still change it.
   */
  async encashmentSuggestion(user: any, id: string) {
    const exit = await this.loadOrFail(id);
    this.assertSameCompany(user, exit.companyId);
    return this.suggestEncashment(exit);
  }

  private async suggestEncashment(exit: EmployeeExit) {
    const emp = exit.employee;
    if (!emp) return { days: 0, dailyPay: 0, amount: 0 };
    const year = Number((exit.lastWorkingDay || todayIst()).slice(0, 4));
    let days = 0;
    try {
      const balances = await this.leavePolicy.balancesFor(emp, year, exit.lastWorkingDay || todayIst());
      days = balances.filter((b) => b.encashable).reduce((sum, b) => sum + Math.max(0, b.available), 0);
    } catch (err) {
      this.logger.warn(`Could not read leave balances: ${err?.message}`);
    }
    const monthly = Number(String(emp.salary || '0').replace(/[^\d.]/g, '')) || 0;
    const dailyPay = Math.round((monthly / 30) * 100) / 100;
    return { days, dailyPay, amount: Math.round(days * dailyPay * 100) / 100 };
  }

  // ── helpers ────────────────────────────────────────────────────────────

  private isSuperAdmin(user: any) {
    return isPlatformAdmin(user);
  }

  private companyOf(user: any): string | undefined {
    return user?.company?.id || user?.companyId;
  }

  /** Admins may only touch exits in their active company. */
  private assertSameCompany(user: any, companyId?: string | null) {
    if (this.isSuperAdmin(user)) return;
    if (!companyId || companyId !== this.companyOf(user)) {
      throw new ForbiddenException('This exit belongs to another company');
    }
  }

  private buildChecklist(): ExitChecklistItem[] {
    return DEFAULT_CHECKLIST.map((i) => ({ ...i, done: false, doneById: null, doneByName: null, doneAt: null }));
  }

  private computeNet(s: ExitSettlement): number {
    const n = (v?: number) => Number(v) || 0;
    const net =
      n(s.pendingSalary) + n(s.leaveEncashment) + n(s.bonus) + n(s.otherEarnings) -
      n(s.noticeRecovery) - n(s.otherDeductions);
    return Math.round(net * 100) / 100;
  }

  private async findOpenExit(employeeId: string) {
    return this.exitRepo.findOne({
      where: { employeeId, status: In(OPEN_EXIT_STATUSES) },
    });
  }

  private async loadOrFail(id: string) {
    const exit = await this.exitRepo.findOne({
      where: { id },
      relations: ['employee', 'employee.user', 'employee.department', 'employee.designation'],
    });
    if (!exit) throw new NotFoundException('Exit record not found');
    return exit;
  }

  private async notifyAdmins(companyId: string, title: string, message: string, metadata: any) {
    if (!companyId) return;
    try {
      await this.notificationsService.send({
        title,
        message,
        type: 'both',
        recipientFilter: 'admin',
        companyId,
        metadata,
      });
    } catch (err) {
      this.logger.warn(`Admin notification failed: ${err?.message}`);
    }
  }

  private async notifyEmployee(exit: EmployeeExit, title: string, message: string) {
    const userId = exit.employee?.userId;
    // Without a user id, the 'employees' filter would fan out to everyone.
    if (!userId || !exit.companyId) return;
    try {
      await this.notificationsService.send({
        title,
        message,
        type: 'both',
        recipientFilter: 'employees',
        recipientIds: [userId],
        companyId: exit.companyId,
        metadata: { type: 'EXIT_STATUS', exitId: exit.id, status: exit.status },
      });
    } catch (err) {
      this.logger.warn(`Employee notification failed: ${err?.message}`);
    }
  }

  // ── employee self-service ──────────────────────────────────────────────

  private async getOwnEmployee(user: any) {
    const companyId = this.companyOf(user);
    const employee = await this.employeeRepo.findOne({
      where: companyId
        ? { userId: user.id, companyId, isDeleted: false }
        : { userId: user.id, isDeleted: false },
      relations: ['user'],
    });
    if (!employee) throw new NotFoundException('No employee profile found for your account');
    return employee;
  }

  async getMine(user: any) {
    const employee = await this.getOwnEmployee(user);
    const exit = await this.exitRepo.findOne({
      where: { employeeId: employee.id },
      order: { createdAt: 'DESC' },
    });
    return { exit: exit || null, defaultNoticePeriodDays: DEFAULT_NOTICE_DAYS };
  }

  async resign(user: any, dto: ResignDto) {
    const employee = await this.getOwnEmployee(user);
    if (await this.findOpenExit(employee.id)) {
      throw new ConflictException('You already have a resignation in progress');
    }

    const noticeDate = todayIst();
    if (dto.requestedLastDay && dto.requestedLastDay < noticeDate) {
      throw new BadRequestException('Last working day cannot be in the past');
    }

    const exit = await this.exitRepo.save(
      this.exitRepo.create({
        companyId: employee.companyId,
        employeeId: employee.id,
        type: 'resignation',
        status: 'requested',
        reason: dto.reason.trim(),
        noticeDate,
        noticePeriodDays: DEFAULT_NOTICE_DAYS,
        requestedLastDay: dto.requestedLastDay || null,
        lastWorkingDay: dto.requestedLastDay || addDays(noticeDate, DEFAULT_NOTICE_DAYS),
        checklist: this.buildChecklist(),
        initiatedById: user.id,
        initiatedByName: fullName(user),
      }),
    );

    await this.notifyAdmins(
      employee.companyId,
      'Resignation submitted',
      `${fullName(employee.user)} has submitted a resignation. Requested last day: ${exit.lastWorkingDay}.`,
      { type: 'EXIT_REQUESTED', exitId: exit.id, employeeId: employee.id },
    );
    await this.notifyUser(employee.companyId, await this.managerUserId(employee), user.id,
      'Resignation from your team',
      `${fullName(employee.user)} has submitted a resignation. Requested last day: ${exit.lastWorkingDay}.`,
      { type: 'EXIT_REQUESTED', exitId: exit.id, employeeId: employee.id });
    return exit;
  }

  async withdraw(user: any, id: string) {
    const exit = await this.loadOrFail(id);
    if (exit.employee?.userId !== user.id) {
      throw new ForbiddenException('You can only withdraw your own resignation');
    }
    if (exit.status !== 'requested') {
      throw new BadRequestException(
        'Your resignation has already been accepted. Please talk to HR to withdraw it.',
      );
    }
    exit.status = 'withdrawn';
    const saved = await this.exitRepo.save(exit);
    await this.notifyAdmins(
      exit.companyId,
      'Resignation withdrawn',
      `${fullName(exit.employee?.user)} has withdrawn their resignation.`,
      { type: 'EXIT_WITHDRAWN', exitId: exit.id },
    );
    return saved;
  }

  // ── admin ──────────────────────────────────────────────────────────────

  async findAll(user: any, query: { status?: string; companyId?: string; search?: string }) {
    const companyId = this.isSuperAdmin(user) ? query.companyId || this.companyOf(user) : this.companyOf(user);

    const qb = this.exitRepo
      .createQueryBuilder('exit')
      .leftJoinAndSelect('exit.employee', 'employee')
      .leftJoinAndSelect('employee.user', 'user')
      .leftJoinAndSelect('employee.department', 'department')
      .leftJoinAndSelect('employee.designation', 'designation')
      .orderBy('exit.createdAt', 'DESC');

    if (companyId) qb.andWhere('exit.companyId = :companyId', { companyId });
    if (query.status && query.status !== 'all') {
      const statuses = String(query.status).split(',').map((s) => s.trim()).filter(Boolean);
      qb.andWhere('exit.status IN (:...statuses)', { statuses });
    }
    if (query.search) {
      qb.andWhere(
        `(LOWER(user.firstName) LIKE :q OR LOWER(user.lastName) LIKE :q OR LOWER(user.email) LIKE :q OR LOWER(employee.employeeCode) LIKE :q)`,
        { q: `%${String(query.search).toLowerCase()}%` },
      );
    }
    return qb.getMany();
  }

  async stats(user: any, companyIdParam?: string) {
    const companyId = this.isSuperAdmin(user) ? companyIdParam || this.companyOf(user) : this.companyOf(user);
    const where: any = companyId ? { companyId } : {};
    const all = await this.exitRepo.find({ where, select: ['id', 'status', 'lastWorkingDay', 'completedAt', 'type'] });

    const today = todayIst();
    const in7 = addDays(today, 7);
    const monthStart = `${today.slice(0, 7)}-01`;
    return {
      requested: all.filter((e) => e.status === 'requested').length,
      noticePeriod: all.filter((e) => e.status === 'notice_period').length,
      leavingThisWeek: all.filter(
        (e) => e.status === 'notice_period' && e.lastWorkingDay && e.lastWorkingDay >= today && e.lastWorkingDay <= in7,
      ).length,
      overdue: all.filter((e) => e.status === 'notice_period' && e.lastWorkingDay && e.lastWorkingDay < today).length,
      completedThisMonth: all.filter(
        (e) => e.status === 'completed' && e.completedAt && toIsoDate(new Date(e.completedAt)) >= monthStart,
      ).length,
    };
  }

  async findOne(user: any, id: string) {
    const exit = await this.loadOrFail(id);
    const isOwn = exit.employee?.userId === user.id;
    if (!isOwn) this.assertSameCompany(user, exit.companyId);
    return exit;
  }

  async initiate(user: any, dto: InitiateExitDto) {
    const employee = await this.employeeRepo.findOne({
      where: { id: dto.employeeId, isDeleted: false },
      relations: ['user'],
    });
    if (!employee) throw new NotFoundException('Employee not found');
    this.assertSameCompany(user, employee.companyId);
    if (employee.userId === user.id) {
      throw new BadRequestException('Use the resignation page to submit your own resignation');
    }
    if (!isCompanyAdmin(user) && (await this.isAdminOf(employee.userId, employee.companyId))) {
      throw new ForbiddenException('Only an admin can start an exit for a company admin');
    }
    if (await this.findOpenExit(employee.id)) {
      throw new ConflictException('This employee already has an exit in progress');
    }

    const noticeDate = dto.noticeDate || todayIst();
    const noticePeriodDays = dto.noticePeriodDays ?? DEFAULT_NOTICE_DAYS;
    const lastWorkingDay = dto.lastWorkingDay || addDays(noticeDate, noticePeriodDays);
    if (lastWorkingDay < noticeDate) {
      throw new BadRequestException('Last working day must be on or after the notice date');
    }

    const exit = await this.exitRepo.save(
      this.exitRepo.create({
        companyId: employee.companyId,
        employeeId: employee.id,
        type: dto.type,
        // Admin-initiated exits are already decided, so they go straight to notice
        status: 'notice_period',
        reason: dto.reason?.trim() || null,
        noticeDate,
        noticePeriodDays,
        lastWorkingDay,
        adminNote: dto.adminNote?.trim() || null,
        checklist: this.buildChecklist(),
        initiatedById: user.id,
        initiatedByName: fullName(user),
        decidedById: user.id,
        decidedByName: fullName(user),
        decidedAt: new Date(),
      }),
    );
    exit.employee = employee;
    await this.notifyEmployee(
      exit,
      'Exit process started',
      `Your exit process has been started. Your last working day is ${lastWorkingDay}.`,
    );
    return exit;
  }

  async approve(user: any, id: string, dto: ApproveExitDto) {
    const exit = await this.loadOrFail(id);
    this.assertSameCompany(user, exit.companyId);
    if (exit.status !== 'requested') {
      throw new BadRequestException(`Only pending resignations can be accepted (this one is ${exit.status})`);
    }
    if (dto.noticePeriodDays != null) exit.noticePeriodDays = dto.noticePeriodDays;
    exit.lastWorkingDay =
      dto.lastWorkingDay || exit.lastWorkingDay || addDays(exit.noticeDate, exit.noticePeriodDays);
    if (exit.lastWorkingDay < exit.noticeDate) {
      throw new BadRequestException('Last working day must be on or after the notice date');
    }
    if (dto.adminNote) exit.adminNote = dto.adminNote.trim();
    exit.status = 'notice_period';
    exit.decidedById = user.id;
    exit.decidedByName = fullName(user);
    exit.decidedAt = new Date();
    const saved = await this.exitRepo.save(exit);
    await this.notifyEmployee(
      saved,
      'Resignation accepted',
      `Your resignation has been accepted. Your last working day is ${saved.lastWorkingDay}.`,
    );
    await this.notifyUser(saved.companyId, await this.managerUserId(saved.employee), user.id,
      'Resignation accepted',
      `${fullName(saved.employee?.user)}'s resignation was accepted. Last working day: ${saved.lastWorkingDay}.`,
      { type: 'EXIT_ACCEPTED', exitId: saved.id, employeeId: saved.employeeId });
    return saved;
  }

  async reject(user: any, id: string, dto: DecisionNoteDto) {
    const exit = await this.loadOrFail(id);
    this.assertSameCompany(user, exit.companyId);
    if (exit.status !== 'requested') {
      throw new BadRequestException(`Only pending resignations can be declined (this one is ${exit.status})`);
    }
    exit.status = 'rejected';
    exit.adminNote = dto.adminNote?.trim() || exit.adminNote;
    exit.decidedById = user.id;
    exit.decidedByName = fullName(user);
    exit.decidedAt = new Date();
    const saved = await this.exitRepo.save(exit);
    await this.notifyEmployee(
      saved,
      'Resignation not accepted',
      `Your resignation was not accepted${saved.adminNote ? `: ${saved.adminNote}` : '.'} Please talk to HR.`,
    );
    return saved;
  }

  /** Admin cancels an exit that is in progress (e.g. employee was retained). */
  async cancel(user: any, id: string, dto: DecisionNoteDto) {
    const exit = await this.loadOrFail(id);
    this.assertSameCompany(user, exit.companyId);
    if (!OPEN_EXIT_STATUSES.includes(exit.status as any)) {
      throw new BadRequestException('Only open exits can be cancelled');
    }
    exit.status = 'withdrawn';
    if (dto.adminNote) exit.adminNote = dto.adminNote.trim();
    const saved = await this.exitRepo.save(exit);
    await this.notifyEmployee(saved, 'Exit cancelled', 'Your exit process has been cancelled. You remain an active employee.');
    return saved;
  }

  async update(user: any, id: string, dto: UpdateExitDto) {
    const exit = await this.loadOrFail(id);
    this.assertSameCompany(user, exit.companyId);
    if (['rejected', 'withdrawn'].includes(exit.status)) {
      throw new BadRequestException('This exit is closed and can no longer be edited');
    }

    if (dto.type) exit.type = dto.type;
    if (dto.reason !== undefined) exit.reason = dto.reason?.trim() || null;
    if (dto.adminNote !== undefined) exit.adminNote = dto.adminNote?.trim() || null;
    if (dto.noticePeriodDays != null) exit.noticePeriodDays = dto.noticePeriodDays;
    if (dto.lastWorkingDay) {
      if (dto.lastWorkingDay < exit.noticeDate) {
        throw new BadRequestException('Last working day must be on or after the notice date');
      }
      exit.lastWorkingDay = dto.lastWorkingDay;
    }

    if (dto.exitInterview) {
      exit.exitInterview = { ...(exit.exitInterview || {}), ...dto.exitInterview };
      this.markChecklist(exit, 'exit_interview', true, user);
    }

    const wasPaid = exit.settlement?.status === 'paid';
    if (dto.settlement) {
      // First settlement: leave encashment starts from the leave balance unless HR typed one.
      const prefill: Partial<ExitSettlement> = {};
      if (!exit.settlement && dto.settlement.leaveEncashment === undefined) {
        prefill.leaveEncashment = (await this.suggestEncashment(exit)).amount;
      }
      const merged: ExitSettlement = { status: 'pending', ...prefill, ...(exit.settlement || {}), ...dto.settlement };
      merged.netAmount = this.computeNet(merged);
      if (merged.status === 'paid' && !merged.paidOn) merged.paidOn = todayIst();
      if (merged.status !== 'paid') merged.paidOn = null;
      exit.settlement = merged;
      this.markChecklist(exit, 'final_settlement', merged.status === 'paid', user);
    }

    const saved = await this.exitRepo.save(exit);
    if (!wasPaid && saved.settlement?.status === 'paid') {
      // No amount in the message: pushes show on the lock screen.
      await this.notifyUser(saved.companyId, saved.employee?.userId, user.id, 'Final settlement paid',
        `Your full and final settlement was paid on ${saved.settlement.paidOn}. Contact HR for the statement.`,
        { type: 'EXIT_SETTLEMENT_PAID', exitId: saved.id });
    }
    return saved;
  }

  private markChecklist(exit: EmployeeExit, key: string, done: boolean, user: any) {
    const list = exit.checklist?.length ? exit.checklist : this.buildChecklist();
    exit.checklist = list.map((item) =>
      item.key !== key || item.done === done
        ? item
        : {
            ...item,
            done,
            doneById: done ? user.id : null,
            doneByName: done ? fullName(user) : null,
            doneAt: done ? new Date().toISOString() : null,
          },
    );
  }

  async updateChecklist(user: any, id: string, dto: ChecklistUpdateDto) {
    const exit = await this.loadOrFail(id);
    this.assertSameCompany(user, exit.companyId);
    if (exit.status !== 'notice_period') {
      throw new BadRequestException('The checklist can only be updated during the notice period');
    }
    const list = exit.checklist?.length ? exit.checklist : this.buildChecklist();
    if (!list.some((i) => i.key === dto.key)) throw new BadRequestException('Unknown checklist item');
    exit.checklist = list;
    this.markChecklist(exit, dto.key, dto.done, user);
    return this.exitRepo.save(exit);
  }

  async complete(user: any, id: string, dto: CompleteExitDto) {
    const exit = await this.loadOrFail(id);
    this.assertSameCompany(user, exit.companyId);
    if (exit.status !== 'notice_period') {
      throw new BadRequestException('Only exits in the notice period can be completed');
    }
    const pending = (exit.checklist || []).filter((i) => !i.done);
    if (pending.length && !dto.force) {
      throw new BadRequestException(
        `Checklist incomplete: ${pending.map((i) => i.label).join(', ')}`,
      );
    }
    // Company assets still issued to the leaver (from HR > Assets).
    const unreturned = await this.assetRepo.find({ where: { assignedEmployeeId: exit.employeeId, status: 'assigned' } });
    if (unreturned.length && !dto.force) {
      throw new BadRequestException(
        `Assets not returned: ${unreturned.map((a) => a.name + (a.assetTag ? ` (${a.assetTag})` : '')).join(', ')}. Take them back first, or complete anyway.`,
      );
    }
    const leaverIsAdmin = await this.isAdminOf(exit.employee?.userId, exit.companyId);
    if (leaverIsAdmin && !isCompanyAdmin(user)) {
      throw new ForbiddenException('Only an admin can complete the exit of a company admin');
    }

    exit.status = 'completed';
    exit.completedAt = new Date();
    exit.completedByName = fullName(user);
    if (!exit.lastWorkingDay) exit.lastWorkingDay = todayIst();
    const saved = await this.exitRepo.save(exit);

    // Mark the employee as gone so they drop out of lists, payroll and attendance
    await this.employeeRepo.update(exit.employeeId, {
      status: TERMINATED_TYPES.includes(exit.type) ? 'terminated' : 'inactive',
    });

    await this.cleanUpAfterExit(exit);

    // Block login — unless they still work for another company on this platform.
    // A company admin keeps theirs (same rule as removing an employee).
    if (!dto.keepLoginActive && exit.employee?.userId && !leaverIsAdmin) {
      const otherActive = await this.employeeRepo.count({
        where: {
          userId: exit.employee.userId,
          id: Not(exit.employeeId),
          isDeleted: false,
          status: 'active',
        },
      });
      if (!otherActive) {
        await this.userRepo.update(exit.employee.userId, { isActive: false });
        evictAuthUser(exit.employee.userId);
      }
    }

    await this.notifyUser(saved.companyId, exit.employee?.userId, user.id, 'Your exit is complete',
      `Your exit is complete. Last working day: ${saved.lastWorkingDay}. Thank you for your time with us.`,
      { type: 'EXIT_COMPLETED', exitId: saved.id });
    await this.notifyUser(saved.companyId, await this.managerUserId(exit.employee), user.id, 'Team member has left',
      `${fullName(exit.employee?.user)} has left (last working day ${saved.lastWorkingDay}).`,
      { type: 'EXIT_COMPLETED', exitId: saved.id, employeeId: saved.employeeId });

    return saved;
  }

  /**
   * After someone leaves: their direct reports move to the leaver's own
   * manager, reviews they were giving move with them, their own open
   * reviews and onboarding are closed, and leave waiting for their approval
   * goes to HR.
   */
  private async cleanUpAfterExit(exit: EmployeeExit) {
    const leaver = exit.employee;
    if (!leaver) return;
    try {
      const nextManagerId = leaver.reportingManagerId || null;
      const nextManager = nextManagerId
        ? await this.employeeRepo.findOne({ where: { id: nextManagerId }, relations: ['user'] })
        : null;
      await this.employeeRepo.update(
        { reportingManagerId: leaver.id },
        { reportingManagerId: nextManagerId, manager: nextManager ? fullName(nextManager.user) : null } as any,
      );
      await this.reviewRepo.update(
        { reviewerEmployeeId: leaver.id, status: Not('completed') },
        { reviewerEmployeeId: nextManagerId },
      );
      await this.reviewRepo.delete({ employeeId: leaver.id, status: Not('completed') });
      await this.onboardingRepo.update(
        { employeeId: leaver.id, status: In(['pending', 'in_progress']) },
        { status: 'cancelled' },
      );
      // Leave requests still waiting for the leaver's first (manager) approval
      // skip that step and go to HR. Overtime, WFH and corrections follow the
      // current reporting manager, so moving the reports above covers them.
      const waiting = await this.leaveRepo.find({
        where: { managerEmployeeId: leaver.id, managerStatus: 'pending' } as any,
        select: ['id'],
      });
      if (waiting.length) {
        await this.leaveRepo.update(
          { id: In(waiting.map((l) => l.id)) },
          { managerStatus: 'skipped', managerEmployeeId: null } as any,
        );
        await this.notifyAdmins(exit.companyId, 'Leave requests need HR',
          `${fullName(leaver.user)} has left. ${waiting.length} leave request(s) waiting for their approval now need an HR decision.`,
          { type: 'LEAVE_MANAGER_LEFT', employeeId: leaver.id });
      }
    } catch (err) {
      this.logger.warn(`Exit clean-up was not finished: ${err?.message}`);
    }
  }
}
