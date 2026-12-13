import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import { Company } from './company.entity';
import { Employee } from '../employees/employee.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { PLANS, TRIAL_DAYS, GRACE_DAYS, planOf, subscriptionState, enforcementOn } from '../../common/plans';
import { PLATFORM_ADMIN_EMAILS } from '../../common/platform';
import { clearAuthCache } from '../auth/jwt.strategy';

export { TRIAL_DAYS };

const PAID_PLANS = new Set(['basic', 'business', 'enterprise']);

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
  ) { }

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

  /** Companies created before trials existed get a fresh 15-day trial once. */
  async backfillTrials(): Promise<void> {
    const missing = await this.companyRepository.find({
      where: [
        { trialEndsAt: IsNull(), plan: 'trial' },
        { trialEndsAt: IsNull(), plan: IsNull() as any },
      ],
    });
    if (!missing.length) return;
    const trialEndsAt = new Date(Date.now() + TRIAL_DAYS * 86400000);
    for (const company of missing) {
      company.plan = company.plan || 'trial';
      company.trialEndsAt = trialEndsAt;
    }
    await this.companyRepository.save(missing);
  }

  async getSubscription(id: string) {
    await this.backfillTrials();
    const company = await this.companyRepository.findOne({ where: { id } });
    if (!company) throw new NotFoundException('Company not found');
    return describeSubscription(company, {
      activeEmployees: await this.activeEmployees(id),
      history: company.planHistory || [],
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
  async updateSubscription(id: string, body: any, actor?: { email?: string; name?: string }) {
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
      const next = new Date(start);
      next.setMonth(next.getMonth() + months);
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
        recipientEmails: PLATFORM_ADMIN_EMAILS,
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
      `SELECT u.id, u.email, u."firstName", u."lastName", u."companyId", u."isActive"
         FROM "user" u
         JOIN user_roles_role ur ON ur."userId" = u.id
         JOIN role r ON r.id = ur."roleId"
        WHERE u."companyId" = ANY($1) AND LOWER(r.name) = 'admin'`, [ids]);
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

  /** Company record for its own members' settings screens — no user rows. */
  async findForSettings(id: string) {
    const company = await this.companyRepository.findOne({ where: { id }, relations: ['departments'] });
    if (!company) throw new NotFoundException('Company not found');
    return company;
  }

  /** Settings update by a company admin: subscription and status fields are stripped. */
  async updateSettings(id: string, data: any) {
    const clean = { ...(data || {}) };
    for (const f of PROTECTED_COMPANY_FIELDS) delete clean[f];
    if (!Object.keys(clean).length) return this.findForSettings(id);
    await this.companyRepository.update(id, clean);
    return this.findForSettings(id);
  }

  async restore(id: string): Promise<Company> {
    return this.update(id, { isDeleted: false });
  }

  async findByEmail(email: string): Promise<Company | null> {
    return this.companyRepository.findOne({ where: { email } });
  }

  async findAll(includeDeleted = false): Promise<Company[]> {
    await this.backfillTrials();
    const findOptions = {
      relations: ['users', 'users.roles'],
    };

    if (includeDeleted) return this.companyRepository.find(findOptions);
    return this.companyRepository.find({ 
      ...findOptions,
      where: { isDeleted: false } 
    });
  }

  async findById(id: string): Promise<Company | null> {
    return this.companyRepository.findOne({
      where: { id },
      relations: ['users', 'departments'],
    });
  }

  async update(id: string, updateData: Partial<Company>): Promise<Company> {
    await this.companyRepository.update(id, updateData);
    if ('status' in updateData || 'isDeleted' in updateData) clearAuthCache();
    return this.findById(id) as Promise<Company>;
  }

  async block(id: string): Promise<Company> {
    return this.update(id, { status: 'blocked' });
  }

  async unblock(id: string): Promise<Company> {
    return this.update(id, { status: 'active' });
  }

  async softDelete(id: string): Promise<Company> {
    return this.update(id, { isDeleted: true });
  }

  // ── Holiday Calendar Management ────────────────────────────────────
  async getHolidays(companyId: string): Promise<any[]> {
    const company = await this.findById(companyId);
    if (!company) {
      throw new NotFoundException(`Company #${companyId} not found`);
    }
    const holidays = Array.isArray(company.holidays) ? company.holidays : [];
    return [...holidays].sort((a, b) => (a.date > b.date ? 1 : -1));
  }

  async addHoliday(
    companyId: string,
    holidayData: { name: string; date: string; type?: 'full' | 'half'; description?: string; category?: string },
  ): Promise<{ holiday: any; holidays: any[] }> {
    if (!holidayData?.name || !holidayData?.date) {
      throw new BadRequestException('Holiday name and date are required');
    }
    const company = await this.findById(companyId);
    if (!company) {
      throw new NotFoundException(`Company #${companyId} not found`);
    }

    const currentHolidays = Array.isArray(company.holidays) ? [...company.holidays] : [];
    const id = `hol_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    const newHoliday = {
      id,
      name: holidayData.name.trim(),
      date: holidayData.date,
      type: (holidayData.type === 'half' ? 'half' : 'full') as 'full' | 'half',
      description: holidayData.description?.trim() || '',
      category: holidayData.category || 'General',
    };

    // Upsert by date
    const existingIndex = currentHolidays.findIndex((h) => h.date === holidayData.date);
    if (existingIndex >= 0) {
      currentHolidays[existingIndex] = { ...currentHolidays[existingIndex], ...newHoliday };
    } else {
      currentHolidays.push(newHoliday);
    }

    currentHolidays.sort((a, b) => (a.date > b.date ? 1 : -1));
    await this.companyRepository.update(companyId, { holidays: currentHolidays });

    return { holiday: newHoliday, holidays: currentHolidays };
  }

  async updateHoliday(
    companyId: string,
    holidayId: string,
    holidayData: Partial<{ name: string; date: string; type: 'full' | 'half'; description?: string; category?: string }>,
  ): Promise<{ holiday: any; holidays: any[] }> {
    const company = await this.findById(companyId);
    if (!company) {
      throw new NotFoundException(`Company #${companyId} not found`);
    }

    const currentHolidays = Array.isArray(company.holidays) ? [...company.holidays] : [];
    const index = currentHolidays.findIndex((h) => h.id === holidayId || h.date === holidayId);
    if (index === -1) {
      throw new NotFoundException(`Holiday #${holidayId} not found`);
    }

    currentHolidays[index] = {
      ...currentHolidays[index],
      ...holidayData,
      name: holidayData.name !== undefined ? holidayData.name.trim() : currentHolidays[index].name,
      description: holidayData.description !== undefined ? holidayData.description?.trim() : currentHolidays[index].description,
    };

    currentHolidays.sort((a, b) => (a.date > b.date ? 1 : -1));
    await this.companyRepository.update(companyId, { holidays: currentHolidays });

    return { holiday: currentHolidays[index], holidays: currentHolidays };
  }

  async deleteHoliday(companyId: string, holidayId: string): Promise<{ deletedId: string; holidays: any[] }> {
    const company = await this.findById(companyId);
    if (!company) {
      throw new NotFoundException(`Company #${companyId} not found`);
    }

    const currentHolidays = (Array.isArray(company.holidays) ? company.holidays : []).filter(
      (h) => h.id !== holidayId && h.date !== holidayId,
    );

    await this.companyRepository.update(companyId, { holidays: currentHolidays });
    return { deletedId: holidayId, holidays: currentHolidays };
  }

  async bulkSaveHolidays(companyId: string, holidays: any[]): Promise<any[]> {
    const company = await this.findById(companyId);
    if (!company) {
      throw new NotFoundException(`Company #${companyId} not found`);
    }

    const sanitized = (Array.isArray(holidays) ? holidays : [])
      .map((h, idx) => ({
        id: h.id || `hol_${Date.now()}_${idx}_${Math.random().toString(36).substring(2, 6)}`,
        name: String(h.name || '').trim(),
        date: String(h.date || ''),
        type: (h.type === 'half' ? 'half' : 'full') as 'full' | 'half',
        description: h.description ? String(h.description).trim() : '',
        category: h.category || 'General',
      }))
      .filter((h) => h.name && h.date);

    sanitized.sort((a, b) => (a.date > b.date ? 1 : -1));

    await this.companyRepository.update(companyId, { holidays: sanitized });
    return sanitized;
  }
}
