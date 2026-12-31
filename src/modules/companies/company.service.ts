import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import { Company } from './company.entity';
import { Employee } from '../employees/employee.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { PLANS, TRIAL_DAYS, GRACE_DAYS, planOf, subscriptionState, enforcementOn } from '../../common/plans';
import { platformAdminEmails } from '../../common/platform';
import { clearAuthCache } from '../auth/jwt.strategy';
import { UserService } from '../users/user.service';
import { LeavePolicyService } from '../hr/leave-policy.service';

export { TRIAL_DAYS };

const PAID_PLANS = new Set(['basic', 'business', 'enterprise']);

/**
 * `start` plus whole months, kept on the same day of the month where it exists
 * and on the month's last day where it does not (31 Jan + 1 month = 28/29 Feb,
 * not 3 Mar). Time of day is kept.
 */
export function addMonthsClamped(start: Date, months: number): Date {
  const d = new Date(start);
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + months);
  const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, lastDay));
  return d;
}

/** Holiday fields a caller may set; anything else in the body is dropped. */
const HOLIDAY_FIELDS = ['name', 'date', 'type', 'description', 'category'] as const;
const holidayDay = (d: any) => String(d || '').slice(0, 10);

/** Columns a company admin may never set through the general settings update. */
export const PROTECTED_COMPANY_FIELDS = [
  'id', 'plan', 'trialEndsAt', 'subscriptionEndsAt', 'planNote', 'planHistory', 'planRequest',
  'status', 'isDeleted', 'users', 'departments', 'createdAt', 'updatedAt',
];

export function describeSubscription(company: Company, extra: Record<string, any> = {}) {
  const st = subscriptionState(company);
  return {
    companyId: company.id,
    companyName: company.name,
    plan: st.plan.id,
    planName: st.plan.name,
    endsAt: st.endsAt ? st.endsAt.toISOString() : null,
    graceEndsAt: st.graceEndsAt ? st.graceEndsAt.toISOString() : null,
    daysLeft: st.daysLeft,
    graceDaysLeft: st.graceDaysLeft,
    phase: st.phase,
    locked: st.locked,
    enforcement: enforcementOn(),
    note: company.planNote || null,
    trialDays: TRIAL_DAYS,
    graceDays: GRACE_DAYS,
    maxEmployees: st.plan.maxEmployees,
    request: company.planRequest || null,
    status: company.status,
    ...extra,
  };
}

/** A company as the platform admin list shows it — never with user rows or passwords. */
function adminView(company: Company, counts: { users: number; employees: number }, admins: any[]) {
  return {
    id: company.id,
    name: company.name,
    email: company.email,
    logo: (company as any).logo || null,
    industry: (company as any).industry || null,
    status: company.status,
    isDeleted: company.isDeleted,
    createdAt: (company as any).createdAt,
    plan: company.plan || 'trial',
    trialEndsAt: company.trialEndsAt,
    subscriptionEndsAt: company.subscriptionEndsAt,
    planNote: company.planNote,
    planRequest: company.planRequest || null,
    planHistory: company.planHistory || [],
    subscription: describeSubscription(company),
    userCount: counts.users,
    activeEmployees: counts.employees,
    admins,
  };
}

@Injectable()
export class CompanyService {
  constructor(
    @InjectRepository(Company)
    private companyRepository: Repository<Company>,
    @InjectRepository(Employee)
    private employeeRepository: Repository<Employee>,
    private notificationsService: NotificationsService,
    private userService: UserService,
    private leavePolicy: LeavePolicyService,
  ) { }

  /** Leaves touching changed holiday dates get their stored day count redone. */
  private recountLeaves(companyId: string, dates: any[]) {
    const list = dates.map(holidayDay).filter(Boolean);
    if (!list.length) return;
    this.leavePolicy.recountLeaveDays(companyId, list).catch(() => {
      // The holiday change stands; balances already count from the calendar.
    });
  }

  /**
   * In-app notice plus email to the company's own admins (platform actions on
   * their workspace). Skips the person who acted; sends nothing to nobody.
   */
  private async notifyCompanyAdmins(companyId: string, title: string, message: string, type: string, actorId?: string) {
    try {
      const admins = await this.userService.findCompanyAdmins(companyId);
      const ids = admins.map((u) => u.id).filter((id) => id && id !== actorId);
      if (!ids.length) return;
      await this.notificationsService.send({
        title,
        message,
        type: 'both',
        recipientFilter: 'custom',
        recipientIds: ids,
        companyId,
        sentById: actorId,
        excludeUserIds: actorId ? [actorId] : undefined,
        metadata: { type, companyId },
      });
    } catch {
      // A notice must never undo the platform action.
    }
  }

  private activeEmployees(companyId: string) {
    return this.employeeRepository
      .createQueryBuilder('e')
      .where('e.companyId = :companyId', { companyId })
      .andWhere('e.isDeleted = false')
      .andWhere("LOWER(e.status) = 'active'")
      .getCount();
  }

  async create(companyData: Partial<Company>): Promise<Company> {
    const company = this.companyRepository.create({
      ...companyData,
      plan: companyData.plan || 'trial',
      trialEndsAt: companyData.trialEndsAt || new Date(Date.now() + TRIAL_DAYS * 86400000),
    });
    return this.companyRepository.save(company);
  }

  private trialsBackfilled = false;

  /**
   * Companies created before trials existed get a fresh 15-day trial once.
   * Runs once per server start (new companies always get a trial date).
   */
  async backfillTrials(): Promise<void> {
    if (this.trialsBackfilled) return;
    const missing = await this.companyRepository.find({
      where: [
        { trialEndsAt: IsNull(), plan: 'trial' },
        { trialEndsAt: IsNull(), plan: IsNull() as any },
      ],
    });
    this.trialsBackfilled = true;
    if (!missing.length) return;
    const trialEndsAt = new Date(Date.now() + TRIAL_DAYS * 86400000);
    for (const company of missing) {
      company.plan = company.plan || 'trial';
      company.trialEndsAt = trialEndsAt;
    }
    await this.companyRepository.save(missing);
  }

  /** `withHistory`: payment history (amounts, references) for admins only. */
  async getSubscription(id: string, withHistory = true) {
    await this.backfillTrials();
    const company = await this.companyRepository.findOne({ where: { id } });
    if (!company) throw new NotFoundException('Company not found');
    return describeSubscription(company, {
      activeEmployees: await this.activeEmployees(id),
      history: withHistory ? company.planHistory || [] : [],
      plans: Object.values(PLANS).filter((p) => p.id !== 'trial'),
    });
  }

  private pushHistory(company: Company, entry: Record<string, any>) {
    const history = Array.isArray(company.planHistory) ? company.planHistory : [];
    company.planHistory = [{ id: randomUUID(), at: new Date().toISOString(), ...entry }, ...history].slice(0, 200);
  }

  /**
   * Platform admin changes to a company's subscription. Actions:
   *  - extend_trial { days }
   *  - activate { plan, months, amount?, reference?, paidOn?, note? } — after payment;
   *    renewing the same package adds on from the current end date
   *  - set_end { endsAt } — correct a date
   *  - end_now — stop the current package or trial today
   * Older callers that send { plan, months } or { extraDays } still work.
   */
  async updateSubscription(id: string, body: any, actor?: { id?: string; email?: string; name?: string }) {
    const company = await this.companyRepository.findOne({ where: { id } });
    if (!company) throw new NotFoundException('Company not found');
    if (!company.trialEndsAt) {
      company.plan = company.plan || 'trial';
      company.trialEndsAt = new Date(Date.now() + TRIAL_DAYS * 86400000);
    }
    body = body || {};
    const by = actor?.email || 'platform';
    let action = String(body.action || '').toLowerCase();
    if (!action) action = body.plan && String(body.plan).toLowerCase() !== 'trial' ? 'activate' : 'extend_trial';
    const note = body.note !== undefined ? String(body.note || '').trim() || null : undefined;

    if (action === 'extend_trial') {
      const days = Math.round(Number(body.days ?? body.extraDays));
      if (!Number.isFinite(days) || days < 1 || days > 365) {
        throw new BadRequestException('Give between 1 and 365 days.');
      }
      if (PAID_PLANS.has(company.plan) && subscriptionState(company).phase !== 'expired') {
        throw new BadRequestException('This company is on a paid package. Extend the package instead.');
      }
      const currentEnd = company.trialEndsAt ? new Date(company.trialEndsAt) : new Date();
      const start = currentEnd.getTime() > Date.now() ? currentEnd : new Date();
      company.plan = 'trial';
      company.trialEndsAt = new Date(start.getTime() + days * 86400000);
      this.pushHistory(company, { by, action, plan: 'trial', days, note, endsAt: company.trialEndsAt });
    } else if (action === 'activate') {
      const plan = String(body.plan || '').toLowerCase();
      if (!PAID_PLANS.has(plan)) throw new BadRequestException('Choose Basic, Business or Enterprise.');
      const months = Math.round(Number(body.months) || 0);
      if (months < 1 || months > 36) throw new BadRequestException('Months must be between 1 and 36.');
      const amount = body.amount === undefined || body.amount === '' || body.amount === null ? null : Number(body.amount);
      if (amount !== null && (!Number.isFinite(amount) || amount < 0)) {
        throw new BadRequestException('Amount must be a positive number.');
      }
      const limit = planOf(plan).maxEmployees;
      if (limit != null) {
        const active = await this.activeEmployees(company.id);
        if (active > limit) {
          throw new BadRequestException(
            `${planOf(plan).name} allows ${limit} active employees; this company has ${active}. Choose a bigger package.`,
          );
        }
      }
      // Renewing the same package continues from its current end; a change of
      // package (or a lapsed one) starts today.
      const currentEnd = company.subscriptionEndsAt ? new Date(company.subscriptionEndsAt) : null;
      const continues = company.plan === plan && currentEnd && currentEnd.getTime() > Date.now();
      const start = continues ? currentEnd! : new Date();
      const next = addMonthsClamped(start, months);
      company.plan = plan;
      company.subscriptionEndsAt = next;
      company.planRequest = null;
      this.pushHistory(company, {
        by, action, plan, months, amount,
        reference: body.reference ? String(body.reference).trim() : null,
        paidOn: body.paidOn || new Date().toISOString().slice(0, 10),
        note, endsAt: next,
      });
    } else if (action === 'set_end') {
      const end = new Date(body.endsAt);
      if (Number.isNaN(end.getTime())) throw new BadRequestException('Give a valid end date.');
      if (company.plan === 'trial' || !company.plan) company.trialEndsAt = end;
      else company.subscriptionEndsAt = end;
      this.pushHistory(company, { by, action, plan: company.plan || 'trial', note, endsAt: end });
    } else if (action === 'end_now') {
      const now = new Date();
      if (company.plan === 'trial' || !company.plan) company.trialEndsAt = now;
      else company.subscriptionEndsAt = now;
      this.pushHistory(company, { by, action, plan: company.plan || 'trial', note, endsAt: now });
    } else {
      throw new BadRequestException('Unknown action.');
    }

    if (note !== undefined) company.planNote = note;
    await this.companyRepository.save(company);
    clearAuthCache(); // signed-in users see the new plan straight away
    if (action === 'activate') {
      const end = company.subscriptionEndsAt ? new Date(company.subscriptionEndsAt).toISOString().slice(0, 10) : '';
      this.notifyCompanyAdmins(
        company.id,
        'Your package is active',
        `${planOf(company.plan).name} is now active for ${company.name}${end ? ` until ${end}` : ''}.`,
        'PLAN_ACTIVATED',
        actor?.id,
      );
    } else if (action === 'end_now') {
      this.notifyCompanyAdmins(
        company.id,
        'Your package has ended',
        `The ${company.plan === 'trial' || !company.plan ? 'free trial' : `${planOf(company.plan).name} package`} for ${company.name} was ended today. Ask for a package on the Subscription page to keep working.`,
        'PLAN_ENDED',
        actor?.id,
      );
    } else if (action === 'extend_trial' || action === 'set_end') {
      const isTrial = company.plan === 'trial' || !company.plan;
      const endRaw = isTrial ? company.trialEndsAt : company.subscriptionEndsAt;
      const end = endRaw ? new Date(endRaw).toISOString().slice(0, 10) : '';
      this.notifyCompanyAdmins(
        company.id,
        isTrial ? 'Your free trial was changed' : 'Your package end date was changed',
        `The ${isTrial ? 'free trial' : `${planOf(company.plan).name} package`} for ${company.name} now ends${end ? ` on ${end}` : ''}.`,
        'PLAN_CHANGED',
        actor?.id,
      );
    }
    return describeSubscription(company);
  }

  /** A company admin asks for a package; the platform team is emailed and sees it on the Companies page. */
  async requestPackage(companyId: string, body: any, requester: { name: string; email: string }) {
    const company = await this.companyRepository.findOne({ where: { id: companyId } });
    if (!company) throw new NotFoundException('Company not found');
    const plan = String(body?.plan || '').toLowerCase();
    if (!PAID_PLANS.has(plan)) throw new BadRequestException('Choose Basic, Business or Enterprise.');
    const months = Math.round(Number(body?.months) || 12);
    if (months < 1 || months > 36) throw new BadRequestException('Months must be between 1 and 36.');
    const message = String(body?.message || '').trim().slice(0, 1000) || null;
    company.planRequest = { plan, months, message, at: new Date().toISOString(), byName: requester.name, byEmail: requester.email };
    this.pushHistory(company, { by: requester.email, action: 'requested', plan, months, note: message });
    await this.companyRepository.save(company);

    const price = planOf(plan).monthlyPrice;
    this.notificationsService
      .send({
        title: `Package request: ${company.name}`,
        message:
          `${requester.name} (${requester.email}) asked for ${planOf(plan).name} for ${months} month(s)` +
          (price ? ` — about ₹${(price * months).toLocaleString('en-IN')}` : '') +
          `.${message ? ` Message: ${message}` : ''} Activate it from Companies once payment is received.`,
        type: 'email',
        recipientFilter: 'custom',
        recipientEmails: platformAdminEmails(),
        companyId,
        metadata: { type: 'PLAN_REQUEST', companyId },
      })
      .catch(() => undefined);

    return this.getSubscription(companyId);
  }

  async cancelRequest(companyId: string, requesterEmail: string) {
    const company = await this.companyRepository.findOne({ where: { id: companyId } });
    if (!company) throw new NotFoundException('Company not found');
    if (company.planRequest) {
      company.planRequest = null;
      this.pushHistory(company, { by: requesterEmail, action: 'request_cancelled' });
      await this.companyRepository.save(company);
    }
    return this.getSubscription(companyId);
  }

  /** Platform list: companies with counts and admin contacts, no user rows. */
  async listForPlatform() {
    await this.backfillTrials();
    const companies = await this.companyRepository.find({ order: { createdAt: 'DESC' } as any });
    const ids = companies.map((c) => c.id);
    if (!ids.length) return [];
    const em = this.companyRepository.manager;
    const userCounts: any[] = await em.query(
      `SELECT "companyId" AS id, COUNT(*)::int AS n FROM "user" WHERE "companyId" = ANY($1) GROUP BY 1`, [ids]);
    const empCounts: any[] = await em.query(
      `SELECT "companyId" AS id, COUNT(*)::int AS n FROM employee
        WHERE "companyId" = ANY($1) AND "isDeleted" = false AND LOWER(status) = 'active' GROUP BY 1`, [ids]);
    const admins: any[] = await em.query(
      `SELECT DISTINCT u.id, u.email, u."firstName", u."lastName", u."companyId", u."isActive"
         FROM "user" u
         JOIN user_roles_role ur ON ur."userId" = u.id
         JOIN role r ON r.id = ur."roleId"
        WHERE u."companyId" = ANY($1)
          AND (LOWER(r.name) = 'admin' OR (r."isAdmin" = true AND r."companyId" = u."companyId"))`, [ids]);
    const uc = new Map(userCounts.map((r) => [r.id, r.n]));
    const ec = new Map(empCounts.map((r) => [r.id, r.n]));
    return companies.map((c) =>
      adminView(
        c,
        { users: uc.get(c.id) || 0, employees: ec.get(c.id) || 0 },
        admins
          .filter((a) => a.companyId === c.id)
          .map((a) => ({ id: a.id, email: a.email, name: `${a.firstName || ''} ${a.lastName || ''}`.trim(), isActive: a.isActive })),
      ),
    );
  }

  /**
   * Company record for its own members' settings screens — no user rows.
   * `full` (admins and settings editors) adds payment history, package
   * requests and the alert email lists; everyone else gets the member view.
   */
  async findForSettings(id: string, full = true) {
    const company = await this.companyRepository.findOne({ where: { id }, relations: ['departments'] });
    if (!company) throw new NotFoundException('Company not found');
    if (full) return company;
    const { planHistory, planRequest, attendanceAlertEmails, payrollAlertEmails, ...member } = company as any;
    return member;
  }

  /**
   * Settings update by a company admin. Only real settings columns are kept
   * (unknown keys are dropped instead of failing), subscription and status
   * fields are stripped, holidays go through the same clean-up as the holiday
   * routes, and the email must not belong to another company.
   */
  async updateSettings(id: string, data: any) {
    const columns = new Set(this.companyRepository.metadata.columns.map((c) => c.propertyName));
    const clean: Record<string, any> = {};
    for (const [key, value] of Object.entries(data || {})) {
      if (columns.has(key) && !PROTECTED_COMPANY_FIELDS.includes(key)) clean[key] = value;
    }
    if ('holidays' in clean) clean.holidays = this.cleanHolidays(clean.holidays);
    if ('email' in clean) {
      const email = String(clean.email || '').trim().toLowerCase();
      if (!email) {
        delete clean.email;
      } else {
        const other = await this.companyRepository.findOne({ where: { email } });
        if (other && other.id !== id) throw new BadRequestException('Another company already uses this email.');
        clean.email = email;
      }
    }
    if (!Object.keys(clean).length) return this.findForSettings(id);
    await this.companyRepository.update(id, clean);
    // Sessions carry the company; the website reads the office point from it.
    if ('officeLatitude' in clean || 'officeLongitude' in clean || 'officeRadiusMeters' in clean) clearAuthCache();
    return this.findForSettings(id);
  }

  async restore(id: string): Promise<Company> {
    return this.update(id, { isDeleted: false });
  }

  async findByEmail(email: string): Promise<Company | null> {
    return this.companyRepository.findOne({ where: { email } });
  }

  /** Company rows only (used by the seed script to see if the database is empty). */
  async findAll(includeDeleted = false): Promise<Company[]> {
    if (includeDeleted) return this.companyRepository.find();
    return this.companyRepository.find({ where: { isDeleted: false } });
  }

  /** The company row only (no user rows: they are heavy and carry logins). */
  async findById(id: string): Promise<Company | null> {
    return this.companyRepository.findOne({ where: { id } });
  }

  /** Companies by id with people and department counts (COUNT queries, no rows loaded). */
  async findManyWithCounts(ids: string[]): Promise<any[]> {
    if (!ids?.length) return [];
    const companies = await this.companyRepository.find({ where: { id: In(ids) } });
    const em = this.companyRepository.manager;
    const users: any[] = await em.query(
      `SELECT "companyId" AS id, COUNT(*)::int AS n FROM "user" WHERE "companyId" = ANY($1) GROUP BY 1`, [ids]);
    const depts: any[] = await em.query(
      `SELECT "companyId" AS id, COUNT(*)::int AS n FROM department WHERE "companyId" = ANY($1) GROUP BY 1`, [ids]);
    const uc = new Map(users.map((r) => [r.id, r.n]));
    const dc = new Map(depts.map((r) => [r.id, r.n]));
    return companies.map((c) => ({
      ...c,
      totalEmployees: uc.get(c.id) || 0,
      totalDepartments: dc.get(c.id) || 0,
    }));
  }

  /** Just the holiday list (read often by the attendance calendar). */
  private async holidaysOf(companyId: string): Promise<any[]> {
    const row = await this.companyRepository.findOne({ where: { id: companyId }, select: ['id', 'holidays'] });
    if (!row) throw new NotFoundException(`Company #${companyId} not found`);
    return Array.isArray(row.holidays) ? row.holidays : [];
  }

  async update(id: string, updateData: Partial<Company>): Promise<Company> {
    await this.companyRepository.update(id, updateData);
    if ('status' in updateData || 'isDeleted' in updateData) clearAuthCache();
    return this.findById(id) as Promise<Company>;
  }

  async block(id: string, actorId?: string): Promise<Company> {
    const company = await this.update(id, { status: 'blocked' });
    if (company) {
      this.notifyCompanyAdmins(
        id,
        'Your workspace was suspended',
        `${company.name} was suspended by the platform team. Please contact support.`,
        'COMPANY_BLOCKED',
        actorId,
      );
    }
    return company;
  }

  async unblock(id: string): Promise<Company> {
    return this.update(id, { status: 'active' });
  }

  async softDelete(id: string): Promise<Company> {
    return this.update(id, { isDeleted: true });
  }

  // ── Holiday Calendar Management ────────────────────────────────────
  async getHolidays(companyId: string): Promise<any[]> {
    const holidays = await this.holidaysOf(companyId);
    return [...holidays].sort((a, b) => (a.date > b.date ? 1 : -1));
  }

  async addHoliday(
    companyId: string,
    holidayData: { name: string; date: string; type?: 'full' | 'half'; description?: string; category?: string },
  ): Promise<{ holiday: any; holidays: any[] }> {
    if (!holidayData?.name || !holidayData?.date) {
      throw new BadRequestException('Holiday name and date are required');
    }
    const date = holidayDay(holidayData.date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new BadRequestException('Give the date as YYYY-MM-DD.');
    const currentHolidays = [...(await this.holidaysOf(companyId))];
    const taken = currentHolidays.find((h) => holidayDay(h.date) === date);
    if (taken) {
      throw new BadRequestException(`${date} is already a holiday (${taken.name}). Edit that one instead.`);
    }
    const id = `hol_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const newHoliday = {
      id,
      name: String(holidayData.name).trim(),
      date,
      type: (holidayData.type === 'half' ? 'half' : 'full') as 'full' | 'half',
      description: holidayData.description ? String(holidayData.description).trim() : '',
      category: holidayData.category ? String(holidayData.category) : 'General',
    };
    currentHolidays.push(newHoliday);

    currentHolidays.sort((a, b) => (a.date > b.date ? 1 : -1));
    await this.companyRepository.update(companyId, { holidays: currentHolidays });
    this.recountLeaves(companyId, [date]);

    return { holiday: newHoliday, holidays: currentHolidays };
  }

  async updateHoliday(
    companyId: string,
    holidayId: string,
    holidayData: Partial<{ name: string; date: string; type: 'full' | 'half'; description?: string; category?: string }>,
  ): Promise<{ holiday: any; holidays: any[] }> {
    const currentHolidays = [...(await this.holidaysOf(companyId))];
    const index = currentHolidays.findIndex((h) => h.id === holidayId || h.date === holidayId);
    if (index === -1) {
      throw new NotFoundException(`Holiday #${holidayId} not found`);
    }

    const old = currentHolidays[index];
    const body: any = holidayData || {};
    const next: any = { ...old };
    for (const key of HOLIDAY_FIELDS) {
      if (body[key] === undefined) continue;
      if (key === 'name') {
        const name = String(body.name || '').trim();
        if (!name) throw new BadRequestException('Holiday name is required');
        next.name = name;
      } else if (key === 'date') {
        const date = holidayDay(body.date);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new BadRequestException('Give the date as YYYY-MM-DD.');
        const taken = currentHolidays.find((h, i) => i !== index && holidayDay(h.date) === date);
        if (taken) throw new BadRequestException(`${date} is already a holiday (${taken.name}).`);
        next.date = date;
      } else if (key === 'type') {
        next.type = body.type === 'half' ? 'half' : 'full';
      } else if (key === 'description') {
        next.description = body.description ? String(body.description).trim() : '';
      } else {
        next.category = body.category ? String(body.category) : 'General';
      }
    }
    currentHolidays[index] = next;

    currentHolidays.sort((a, b) => (a.date > b.date ? 1 : -1));
    await this.companyRepository.update(companyId, { holidays: currentHolidays });
    // A moved holiday changes both days; a full/half switch changes its own.
    if (next.date !== old.date || next.type !== old.type) this.recountLeaves(companyId, [old.date, next.date]);

    return { holiday: next, holidays: currentHolidays };
  }

  async deleteHoliday(companyId: string, holidayId: string): Promise<{ deletedId: string; holidays: any[] }> {
    const all = await this.holidaysOf(companyId);
    const removed = all.filter((h) => h.id === holidayId || h.date === holidayId);
    if (!removed.length) throw new NotFoundException(`Holiday #${holidayId} not found`);
    const currentHolidays = all.filter((h) => h.id !== holidayId && h.date !== holidayId);

    await this.companyRepository.update(companyId, { holidays: currentHolidays });
    this.recountLeaves(companyId, removed.map((h) => h.date));
    return { deletedId: holidayId, holidays: currentHolidays };
  }

  async bulkSaveHolidays(companyId: string, holidays: any[]): Promise<any[]> {
    const before = await this.holidaysOf(companyId); // 404 for an unknown company
    const sanitized = this.cleanHolidays(holidays);
    await this.companyRepository.update(companyId, { holidays: sanitized });
    const key = (h: any) => `${holidayDay(h.date)}|${h.type}`;
    const was = new Set(before.map(key));
    const now = new Set(sanitized.map(key));
    this.recountLeaves(companyId, [
      ...before.filter((h) => !now.has(key(h))).map((h) => h.date),
      ...sanitized.filter((h) => !was.has(key(h))).map((h) => h.date),
    ]);
    return sanitized;
  }

  /** The one shape a holiday list is stored in (used by the routes and the settings update). */
  private cleanHolidays(holidays: any[]): any[] {
    const sanitized = (Array.isArray(holidays) ? holidays : [])
      .map((h, idx) => ({
        id: h.id || `hol_${Date.now()}_${idx}_${Math.random().toString(36).substring(2, 6)}`,
        name: String(h.name || '').trim(),
        date: String(h.date || ''),
        type: (h.type === 'half' ? 'half' : 'full') as 'full' | 'half',
        description: h.description ? String(h.description).trim() : '',
        category: h.category || 'General',
      }))
      .filter((h) => h.name && h.date)
      // One holiday per day: the first entry for a date wins.
      .filter((h, i, list) => list.findIndex((o) => o.date.slice(0, 10) === h.date.slice(0, 10)) === i);

    sanitized.sort((a, b) => (a.date > b.date ? 1 : -1));
    return sanitized;
  }
}
