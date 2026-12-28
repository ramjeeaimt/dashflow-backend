import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Employee } from '../employees/employee.entity';
import { User } from '../users/user.entity';
import { Company } from '../companies/company.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { AbilityFactory, Action } from '../access-control/ability.factory';
import { HrSettings } from './hr.entities';

export const SUPER_ADMIN_EMAILS = ['admin@difmo.com', 'info@difmo.com', 'hello@system.com'];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whose attendance or leave a person may look at. */
export interface RecordScope {
  /** Undefined only for a platform admin who did not pick a company. */
  companyId?: string;
  /** Null means everyone in the company. */
  employeeIds: string[] | null;
}

export const toIsoDate = (d: Date) => d.toISOString().slice(0, 10);
/** Today's date in IST, the way the rest of the app counts days. */
export const todayIst = () => toIsoDate(new Date(Date.now() + 5.5 * 60 * 60 * 1000));
export const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
export const fullName = (u?: Partial<User> | null) =>
  [u?.firstName, u?.lastName].filter(Boolean).join(' ').trim() || u?.email || 'Someone';
export const employeeName = (e?: Employee | null) => (e?.user ? fullName(e.user) : 'Employee');
export const dateOnly = (v: any): string | null => {
  if (!v) return null;
  if (typeof v === 'string') return v.slice(0, 10);
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : toIsoDate(d);
};

/** Defaults for the per-company HR settings blob. */
export const DEFAULT_HR_SETTINGS = {
  /** Leaves go to the reporting manager first, then HR. */
  managerApprovalForLeaves: true,
  /** Payroll pays overtime only for approved overtime requests. */
  overtimeRequiresApproval: false,
  /** Payroll subtracts PF / ESI / PT / TDS for employees with a salary structure. */
  statutoryEnabled: true,
  pfEmployeeRate: 12,
  pfEmployerRate: 12,
  pfWageCeiling: 15000,
  esiEmployeeRate: 0.75,
  esiEmployerRate: 3.25,
  esiGrossCeiling: 21000,
  defaultPtState: 'karnataka',
  probationMonths: 6,
  regularizationWindowDays: 30,
  /** Payroll adds approved expense claims to net pay. */
  reimburseClaimsInPayroll: true,
  /** Payroll recovers loan instalments. */
  recoverLoansInPayroll: true,
  /** Promotions & salary revisions require CEO / Founder approval before applying & emailing. */
  promotionRequiresApproval: true,
};
export type HrSettingsShape = typeof DEFAULT_HR_SETTINGS;

const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** The calendar part of a company that decides which days are working days. */
export interface WorkCalendar {
  workingDays?: any;
  saturdayRule?: string;
  holidays?: Array<{ date: string; type?: string }>;
}

/**
 * Working days between two ISO dates (inclusive), using the company's
 * working week, Saturday rule and full-day holidays. Used for leave length.
 */
export function countWorkingDays(start: string, end: string, cal?: WorkCalendar | null): number {
  if (!start || !end || start > end) return 0;
  let wd: any = cal?.workingDays;
  if (typeof wd === 'string') {
    try { wd = JSON.parse(wd); } catch { wd = null; }
  }
  const working: string[] = Array.isArray(wd) && wd.length
    ? wd.map((d: any) => String(d).toLowerCase())
    : ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'];
  const rule = cal?.saturdayRule || 'all_working';
  const fullHolidays = new Set(
    (Array.isArray(cal?.holidays) ? cal!.holidays : [])
      .filter((h) => h && h.type !== 'half')
      .map((h) => String(h.date).slice(0, 10)),
  );
  let count = 0;
  const d = new Date(`${start}T00:00:00Z`);
  const last = new Date(`${end}T00:00:00Z`);
  while (d <= last) {
    const iso = toIsoDate(d);
    const name = DAY_NAMES[d.getUTCDay()];
    let isWorking = working.includes(name) && !fullHolidays.has(iso);
    if (isWorking && name === 'saturday') {
      const occurrence = Math.ceil(d.getUTCDate() / 7);
      if (rule === 'all_off') isWorking = false;
      if (rule === 'second_saturday_off' && occurrence === 2) isWorking = false;
      if (rule === 'second_fourth_saturday_off' && (occurrence === 2 || occurrence === 4)) isWorking = false;
    }
    if (isWorking) count++;
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return count;
}

/**
 * Shared plumbing for the HR services: who the caller is, which company they
 * act in, whether they are HR, and how to notify people.
 */
@Injectable()
export class HrContext {
  private readonly logger = new Logger('HrContext');

  constructor(
    @InjectRepository(Employee) readonly employees: Repository<Employee>,
    @InjectRepository(Company) readonly companies: Repository<Company>,
    @InjectRepository(HrSettings) private readonly settingsRepo: Repository<HrSettings>,
    private readonly notifications: NotificationsService,
    private readonly abilities: AbilityFactory,
  ) {}

  isSuperAdmin(user: any) {
    return SUPER_ADMIN_EMAILS.includes(String(user?.email || '').toLowerCase());
  }

  /** CEO, Founder, or Super Admin — authorized to approve promotions & salary revisions. */
  isCeoOrFounder(user: any) {
    if (this.isSuperAdmin(user)) return true;
    return (user?.roles || []).some((r: any) =>
      ['ceo', 'founder', 'ceo & founder'].includes(String(r?.name || '').toLowerCase()),
    );
  }

  /** HR admins are the people allowed to edit employees. */
  isHr(user: any) {
    if (this.isSuperAdmin(user)) return true;
    try {
      return this.abilities.createForUser(user).can(Action.Update, 'employee');
    } catch {
      return false;
    }
  }

  /** CASL check for any action/subject (e.g. 'update', 'leave'). */
  can(user: any, action: string, subject: string) {
    if (this.isSuperAdmin(user)) return true;
    try {
      return this.abilities.createForUser(user).can(action as Action, subject);
    } catch {
      return false;
    }
  }

  /**
   * Like `can`, but only when the right covers every record. Everyone holds
   * `update attendance` for their own row, so `can` alone is true for all staff.
   */
  canForAll(user: any, action: string, subject: string) {
    if (this.isSuperAdmin(user)) return true;
    return this.abilities
      .createForUser(user)
      .rulesFor(action as Action, subject)
      .some((rule) => !rule.inverted && !rule.conditions);
  }

  /** May correct other people's attendance or leave. */
  managesRecords(user: any, subject: 'attendance' | 'leave') {
    return this.canForAll(user, 'update', 'employee') || this.canForAll(user, 'update', subject);
  }

  /** Sees every person's attendance or leave in the company. */
  seesAllRecords(user: any, subject: 'attendance' | 'leave') {
    return this.managesRecords(user, subject) || this.canForAll(user, 'update', 'payroll');
  }

  /**
   * HR, managers and payroll see the whole company. A reporting manager sees
   * their direct reports, and everyone sees their own records.
   */
  async recordScope(user: any, subject: 'attendance' | 'leave', requestedCompanyId?: string): Promise<RecordScope> {
    if (this.isSuperAdmin(user)) return { companyId: requestedCompanyId || undefined, employeeIds: null };
    const companyId = user?.company?.id || user?.companyId;
    if (!companyId) throw new BadRequestException('Your account is not linked to a company');
    if (this.seesAllRecords(user, subject)) {
      return { companyId, employeeIds: null };
    }
    const me = await this.me(user);
    return { companyId, employeeIds: me ? [me.id, ...(await this.directReportIds(me.id))] : [] };
  }

  /** Finds an employee by employee id or user id, in the company given. Includes people who left. */
  async findEmployee(id: string, companyId?: string): Promise<Employee | null> {
    if (!UUID.test(String(id || ''))) return null;
    const scope = companyId ? { companyId } : {};
    return (
      (await this.employees.findOne({ where: { id, ...scope } })) ||
      (await this.employees.findOne({ where: { userId: id, ...scope }, order: { isDeleted: 'ASC' } }))
    );
  }

  /** The employee whose records are asked for, or an error if the caller may not see them. */
  async viewableEmployee(user: any, id: string, subject: 'attendance' | 'leave'): Promise<Employee> {
    const scope = await this.recordScope(user, subject);
    const employee = await this.findEmployee(id, scope.companyId);
    if (!employee) throw new NotFoundException('Employee not found');
    if (scope.employeeIds && !scope.employeeIds.includes(employee.id)) {
      throw new ForbiddenException(`You can only see your own ${subject} and your team's`);
    }
    return employee;
  }

  /** The employee whose records are about to change: your own, or anyone's if you manage them. */
  async editableEmployee(user: any, id: string, subject: 'attendance' | 'leave'): Promise<Employee> {
    const companyId = this.isSuperAdmin(user) ? undefined : this.companyId(user);
    const employee = await this.findEmployee(id, companyId);
    if (!employee) throw new NotFoundException('Employee not found');
    if (!this.managesRecords(user, subject) && employee.userId !== user.id) {
      throw new ForbiddenException(`You can only manage your own ${subject}`);
    }
    return employee;
  }

  /** Drops salary, address and the like from the employee attached to a record. */
  briefRecord<T extends { employee?: any }>(record: T): T {
    const e = record?.employee;
    if (!e) return record;
    const { id, userId, employeeCode, companyId, departmentId, designationId, avatar, user } = e;
    return {
      ...record,
      employee: {
        id, userId, employeeCode, companyId, departmentId, designationId, avatar,
        user: user && { id: user.id, firstName: user.firstName, lastName: user.lastName, email: user.email },
      },
    };
  }

  assertHr(user: any) {
    if (!this.isHr(user)) throw new ForbiddenException('Only HR can do this');
  }

  /** The company the caller acts in. Super admins may pass one explicitly. */
  companyId(user: any, requested?: string | null): string {
    const own = user?.company?.id || user?.companyId;
    if (requested && this.isSuperAdmin(user)) return requested;
    if (!own) {
      if (requested && this.isSuperAdmin(user)) return requested;
      throw new BadRequestException('Your account is not linked to a company');
    }
    return own;
  }

  assertSameCompany(user: any, companyId?: string | null) {
    if (this.isSuperAdmin(user)) return;
    if (!companyId || companyId !== (user?.company?.id || user?.companyId)) {
      throw new NotFoundException('Record not found');
    }
  }

  /** The caller's own employee record, or null for admins without one. */
  async me(user: any): Promise<Employee | null> {
    const companyId = user?.company?.id || user?.companyId;
    return this.employees.findOne({
      where: companyId
        ? { userId: user.id, companyId, isDeleted: false }
        : { userId: user.id, isDeleted: false },
      relations: ['user', 'company', 'department', 'designation'],
    });
  }

  async meOrFail(user: any): Promise<Employee> {
    const emp = await this.me(user);
    if (!emp) throw new NotFoundException('No employee profile found for your account');
    return emp;
  }

  /** An employee in the caller's company. */
  async employee(user: any, employeeId: string): Promise<Employee> {
    const emp = await this.employees.findOne({
      where: { id: employeeId },
      relations: ['user', 'company', 'department', 'designation'],
    });
    if (!emp || emp.isDeleted) throw new NotFoundException('Employee not found');
    this.assertSameCompany(user, emp.companyId);
    return emp;
  }

  /** Ids of the people who report directly to this employee. */
  async directReportIds(managerEmployeeId: string): Promise<string[]> {
    const rows = await this.employees.find({
      where: { reportingManagerId: managerEmployeeId, isDeleted: false } as any,
      select: ['id'],
    });
    return rows.map((r) => r.id);
  }

  /**
   * HR may act on anyone in the company; a manager only on their direct reports.
   * Returns how the caller is allowed to act, or throws.
   */
  async assertCanApprove(user: any, employee: Employee): Promise<'hr' | 'manager'> {
    this.assertSameCompany(user, employee.companyId);
    if (this.isHr(user)) return 'hr';
    const me = await this.me(user);
    if (me && employee.reportingManagerId === me.id && me.id !== employee.id) return 'manager';
    throw new ForbiddenException('Only HR or this person\'s reporting manager can decide this');
  }

  async settings(companyId: string): Promise<HrSettingsShape> {
    const row = await this.settingsRepo.findOne({ where: { companyId } });
    return { ...DEFAULT_HR_SETTINGS, ...(row?.settings || {}) };
  }

  async saveSettings(companyId: string, patch: Partial<HrSettingsShape>) {
    const current = await this.settings(companyId);
    const clean: Record<string, any> = {};
    for (const key of Object.keys(DEFAULT_HR_SETTINGS)) {
      if (patch[key] === undefined) continue;
      const def = DEFAULT_HR_SETTINGS[key];
      const val = patch[key];
      if (typeof def === 'boolean') clean[key] = Boolean(val);
      else if (typeof def === 'number') {
        const n = Number(val);
        if (!Number.isFinite(n) || n < 0) throw new BadRequestException(`${key} must be a positive number`);
        clean[key] = n;
      } else clean[key] = String(val);
    }
    const settings = { ...current, ...clean };
    await this.settingsRepo.save({ companyId, settings });
    return settings;
  }

  async company(companyId: string) {
    return this.companies.findOne({ where: { id: companyId } });
  }

  /** Push + email to specific users. Never sends with an empty list. */
  async notifyUsers(companyId: string, userIds: Array<string | null | undefined>, title: string, message: string, metadata: any = {}, type: 'push' | 'both' = 'both') {
    const ids = [...new Set(userIds.filter(Boolean))] as string[];
    if (!ids.length || !companyId) return;
    try {
      await this.notifications.send({
        title, message, type,
        recipientFilter: 'employees',
        recipientIds: ids,
        companyId,
        metadata,
      } as any);
    } catch (err) {
      this.logger.warn(`Notification failed: ${err?.message}`);
    }
  }

  async notifyEmployee(emp: Employee | null | undefined, title: string, message: string, metadata: any = {}, type: 'push' | 'both' = 'both') {
    if (!emp?.userId) return;
    return this.notifyUsers(emp.companyId, [emp.userId], title, message, metadata, type);
  }

  async notifyHr(companyId: string, title: string, message: string, metadata: any = {}) {
    if (!companyId) return;
    try {
      await this.notifications.send({
        title, message, type: 'push',
        recipientFilter: 'admin',
        companyId,
        metadata,
      } as any);
    } catch (err) {
      this.logger.warn(`HR notification failed: ${err?.message}`);
    }
  }

  /** Tell the reporting manager (if any) about a request from their report. */
  async notifyManagerOf(emp: Employee, title: string, message: string, metadata: any = {}) {
    if (!emp.reportingManagerId) return false;
    const mgr = await this.employees.findOne({ where: { id: emp.reportingManagerId } });
    if (!mgr?.userId) return false;
    await this.notifyUsers(emp.companyId, [mgr.userId], title, message, metadata, 'both');
    return true;
  }

  actorName(user: any) {
    return fullName(user);
  }
}
