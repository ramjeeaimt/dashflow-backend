import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { randomBytes } from 'crypto';
import { Application } from '../jobs/entities/application.entity';
import { Job } from '../jobs/entities/job.entity';
import { EmployeeService } from '../employees/employee.service';
import { Interview, InterviewFeedback, JobOffer } from './hr.entities';
import { HrContext, employeeName } from './hr.common';
import { isCompanyAdmin } from '../../common/platform';
import {
  CandidateDto,
  CandidateStatusDto,
  ConvertCandidateDto,
  FeedbackDto,
  InterviewDto,
  InterviewStatusDto,
  JobDto,
  OfferDto,
  OfferStatusDto,
} from './hr.dto';

const OFFER_FLOW: Record<string, string[]> = {
  pending_approval: ['approved', 'rejected'],
  approved: ['sent'],
  sent: ['accepted', 'declined'],
};

@Injectable()
export class RecruitmentService {
  constructor(
    private readonly ctx: HrContext,
    private readonly employeeService: EmployeeService,
    @InjectRepository(Application) private readonly applications: Repository<Application>,
    @InjectRepository(Job) private readonly jobs: Repository<Job>,
    @InjectRepository(Interview) private readonly interviews: Repository<Interview>,
    @InjectRepository(InterviewFeedback) private readonly feedback: Repository<InterviewFeedback>,
    @InjectRepository(JobOffer) private readonly offers: Repository<JobOffer>,
  ) {}

  /** An application for one of the caller's company jobs. */
  private async application(id: string, companyId?: string) {
    const app = await this.applications.findOne({ where: { id }, relations: ['job'] });
    if (!app || (companyId && (app.job as any)?.companyId !== companyId)) throw new NotFoundException('Application not found');
    return app;
  }

  // ── Jobs & candidates (company-scoped) ──────────────────────────────────

  async listJobs(user: any) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    const rows = await this.jobs.find({ where: { companyId } as any, order: { createdAt: 'DESC' } });
    if (!rows.length) return [];
    const counts = await this.applications.createQueryBuilder('a')
      .select('a.jobId', 'jobId').addSelect('COUNT(*)', 'n')
      .where('a.jobId IN (:...ids)', { ids: rows.map((j) => j.id) })
      .groupBy('a.jobId').getRawMany();
    return rows.map((j) => ({ ...j, candidates: Number(counts.find((c) => c.jobId === j.id)?.n || 0) }));
  }

  async saveJob(user: any, dto: JobDto, id?: string) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    if (id) {
      const job = await this.jobs.findOne({ where: { id, companyId } as any });
      if (!job) throw new NotFoundException('Job not found');
      return this.jobs.save(Object.assign(job, dto));
    }
    return this.jobs.save(this.jobs.create({ ...dto, companyId, isActive: dto.isActive ?? true } as any));
  }

  async listCandidates(user: any, jobId?: string) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    const qb = this.applications.createQueryBuilder('a')
      .innerJoinAndSelect('a.job', 'j')
      .where('j.companyId = :companyId', { companyId })
      .orderBy('a.createdAt', 'DESC')
      .take(1000);
    if (jobId) qb.andWhere('a.jobId = :jobId', { jobId });
    const rows = await qb.getMany();
    return rows.map((a) => ({ ...a, job: undefined, jobTitle: a.job?.title || null }));
  }

  async addCandidate(user: any, dto: CandidateDto) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    const job = await this.jobs.findOne({ where: { id: dto.jobId, companyId } as any });
    if (!job) throw new NotFoundException('Job not found');
    const dup = await this.applications.findOne({ where: { jobId: job.id, email: dto.email.toLowerCase() } });
    if (dup) throw new ConflictException('This candidate already applied for this job');
    return this.applications.save(this.applications.create({ ...dto, email: dto.email.toLowerCase(), job, jobId: job.id, status: 'PENDING' }));
  }

  async setCandidateStatus(user: any, id: string, dto: CandidateStatusDto) {
    this.ctx.assertHr(user);
    const app = await this.application(id, this.ctx.companyId(user));
    app.status = dto.status as any;
    return this.applications.save(app);
  }

  /** Interviews, panel feedback and offers for one candidate. */
  async pipeline(user: any, applicationId: string) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    const app = await this.application(applicationId, companyId);
    const [interviews, feedback, offers] = await Promise.all([
      this.interviews.find({ where: { applicationId, companyId }, order: { scheduledAt: 'ASC' } }),
      this.feedback.find({ where: { applicationId, companyId }, order: { createdAt: 'ASC' } }),
      this.offers.find({ where: { applicationId, companyId }, order: { createdAt: 'DESC' } }),
    ]);
    const panelIds = [...new Set(interviews.flatMap((i) => i.interviewerIds || []))];
    const panel = panelIds.length ? await this.ctx.employees.find({ where: { id: In(panelIds) }, relations: ['user'] }) : [];
    const ratings = feedback.map((f) => f.rating);
    return {
      application: { id: app.id, fullName: app.fullName, email: app.email, phone: app.phone, status: app.status, jobTitle: app.job?.title || null, experience: app.experience, location: app.location },
      interviews: interviews.map((i) => ({
        ...i,
        panel: (i.interviewerIds || []).map((pid) => ({ id: pid, name: employeeName(panel.find((p) => p.id === pid) || null) })),
        feedback: feedback.filter((f) => f.interviewId === i.id),
      })),
      offers,
      averageRating: ratings.length ? Math.round((ratings.reduce((s, r) => s + r, 0) / ratings.length) * 10) / 10 : null,
    };
  }

  /** Candidates with interview / offer activity, for the hiring board. */
  async board(user: any) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    const [interviews, offers] = await Promise.all([
      this.interviews.find({ where: { companyId }, order: { scheduledAt: 'DESC' }, take: 500 }),
      this.offers.find({ where: { companyId }, order: { createdAt: 'DESC' }, take: 500 }),
    ]);
    const appIds = [...new Set([...interviews.map((i) => i.applicationId), ...offers.map((o) => o.applicationId)])];
    const apps = appIds.length ? await this.applications.find({ where: { id: In(appIds) }, relations: ['job'] }) : [];
    return {
      upcoming: interviews
        .filter((i) => i.status === 'scheduled')
        .sort((a, b) => +new Date(a.scheduledAt) - +new Date(b.scheduledAt))
        .map((i) => {
          const a = apps.find((x) => x.id === i.applicationId);
          return { ...i, candidate: a?.fullName || 'Candidate', jobTitle: a?.job?.title || null };
        }),
      offers: offers.map((o) => {
        const a = apps.find((x) => x.id === o.applicationId);
        return { ...o, candidate: a?.fullName || 'Candidate', email: a?.email || null, jobTitle: a?.job?.title || null };
      }),
    };
  }

  async schedule(user: any, dto: InterviewDto) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    const app = await this.application(dto.applicationId, companyId);
    if (!dto.interviewerIds.length) throw new BadRequestException('Add at least one interviewer');
    const panel = await this.ctx.employees.find({ where: { id: In(dto.interviewerIds), companyId }, relations: ['user'] });
    if (panel.length !== new Set(dto.interviewerIds).size) throw new BadRequestException('Some interviewers are not in your company');
    const row = await this.interviews.save(this.interviews.create({ ...dto, companyId, scheduledAt: new Date(dto.scheduledAt) }));
    if (['PENDING', 'REVIEWED'].includes(app.status)) {
      app.status = 'SHORTLISTED';
      await this.applications.save(app);
    }
    const when = new Date(dto.scheduledAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
    await this.ctx.notifyUsers(companyId, panel.map((p) => p.userId), 'Interview scheduled',
      `${dto.round} with ${app.fullName}${app.job?.title ? ` for ${app.job.title}` : ''} on ${when} (${dto.mode.replace('_', ' ')}).`,
      { type: 'INTERVIEW', id: row.id }, 'both');
    return row;
  }

  async setInterviewStatus(user: any, id: string, dto: InterviewStatusDto) {
    this.ctx.assertHr(user);
    const row = await this.interviews.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Interview not found');
    this.ctx.assertSameCompany(user, row.companyId);
    row.status = dto.status;
    await this.interviews.save(row);
    if (dto.status === 'completed') {
      const app = await this.application(row.applicationId, row.companyId);
      if (['PENDING', 'REVIEWED', 'SHORTLISTED', 'CALL DONE'].includes(app.status)) {
        app.status = 'INTERVIEW DONE';
        await this.applications.save(app);
      }
    }
    return row;
  }

  /** Interviews where the caller sits on the panel. */
  async myInterviews(user: any) {
    const me = await this.ctx.meOrFail(user);
    const rows = await this.interviews.createQueryBuilder('i')
      .where('i.companyId = :c', { c: me.companyId })
      .andWhere('i."interviewerIds" @> :me::jsonb', { me: JSON.stringify([me.id]) })
      .orderBy('i.scheduledAt', 'DESC')
      .take(200)
      .getMany();
    if (!rows.length) return [];
    const apps = await this.applications.find({ where: { id: In(rows.map((r) => r.applicationId)) }, relations: ['job'] });
    const mine = await this.feedback.find({ where: { interviewerEmployeeId: me.id, interviewId: In(rows.map((r) => r.id)) } });
    return rows.map((i) => {
      const a = apps.find((x) => x.id === i.applicationId);
      return {
        ...i,
        candidate: a?.fullName || 'Candidate',
        candidateEmail: a?.email || null,
        jobTitle: a?.job?.title || null,
        myFeedback: mine.find((f) => f.interviewId === i.id) || null,
      };
    });
  }

  async submitFeedback(user: any, interviewId: string, dto: FeedbackDto) {
    const me = await this.ctx.meOrFail(user);
    const row = await this.interviews.findOne({ where: { id: interviewId } });
    if (!row || row.companyId !== me.companyId) throw new NotFoundException('Interview not found');
    if (!(row.interviewerIds || []).includes(me.id)) throw new ForbiddenException('You are not on this interview panel');
    if (row.status === 'cancelled') throw new BadRequestException('This interview was cancelled');
    const existing = await this.feedback.findOne({ where: { interviewId, interviewerEmployeeId: me.id } });
    const saved = await this.feedback.save({
      ...(existing || {}),
      ...dto,
      companyId: row.companyId,
      interviewId,
      applicationId: row.applicationId,
      interviewerEmployeeId: me.id,
      interviewerName: employeeName(me),
    } as InterviewFeedback);
    if (row.status === 'scheduled') {
      row.status = 'completed';
      await this.interviews.save(row);
    }
    return saved;
  }

  // ── Offers ──────────────────────────────────────────────────────────────

  async createOffer(user: any, dto: OfferDto) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    const app = await this.application(dto.applicationId, companyId);
    const open = await this.offers.findOne({ where: { applicationId: app.id, companyId, status: In(['pending_approval', 'approved', 'sent', 'accepted']) } });
    if (open) throw new ConflictException('This candidate already has an open offer');
    const row = await this.offers.save(this.offers.create({ ...dto, companyId, createdByName: this.ctx.actorName(user), createdById: user?.id || null }));
    // No pay figure: this reaches every admin's phone.
    await this.ctx.notifyHr(companyId, 'Offer waiting for approval',
      `${this.ctx.actorName(user)} drafted an offer for ${app.fullName}: ${dto.designation}. Open Hiring to review it.`,
      { type: 'OFFER', id: row.id });
    return row;
  }

  async setOfferStatus(user: any, id: string, dto: OfferStatusDto) {
    this.ctx.assertHr(user);
    const row = await this.offers.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Offer not found');
    this.ctx.assertSameCompany(user, row.companyId);
    const allowed = OFFER_FLOW[row.status] || [];
    if (!allowed.includes(dto.status)) {
      throw new BadRequestException(`An offer that is ${row.status.replace('_', ' ')} cannot be marked ${dto.status}`);
    }
    const deciding = dto.status === 'approved' || dto.status === 'rejected';
    // A second person approves: the drafter may not, unless the company allows
    // it or they are the company admin (one-person HR teams are not stuck).
    if (dto.status === 'approved' && row.createdById && row.createdById === user?.id && !isCompanyAdmin(user)) {
      const settings = await this.ctx.settings(row.companyId);
      if (!settings.offerCreatorMayApprove) {
        throw new ForbiddenException('You drafted this offer. Someone else in HR, or an admin, must approve it.');
      }
    }
    row.status = dto.status;
    if (deciding) {
      row.approvedByName = this.ctx.actorName(user);
      row.approvedAt = new Date();
    }
    await this.offers.save(row);
    if (deciding && row.createdById && row.createdById !== user?.id) {
      await this.ctx.notifyUsers(row.companyId, [row.createdById], `Offer ${dto.status}`,
        `${this.ctx.actorName(user)} ${dto.status} the ${row.designation} offer you drafted.`,
        { type: 'OFFER', id: row.id }, 'push');
    }
    if (dto.status === 'accepted') {
      const app = await this.application(row.applicationId, row.companyId);
      app.status = 'SELECTED';
      await this.applications.save(app);
    }
    return row;
  }

  /** Turns an accepted offer into an employee account; onboarding starts automatically. */
  async convert(user: any, offerId: string, dto: ConvertCandidateDto) {
    this.ctx.assertHr(user);
    const offer = await this.offers.findOne({ where: { id: offerId } });
    if (!offer) throw new NotFoundException('Offer not found');
    this.ctx.assertSameCompany(user, offer.companyId);
    if (offer.status !== 'accepted') throw new BadRequestException('Only an accepted offer can be turned into an employee');
    if (offer.employeeId) throw new ConflictException('This candidate is already an employee');
    const app = await this.application(offer.applicationId, offer.companyId);
    const designationId = dto.designationId || undefined;
    const departmentId = dto.departmentId || offer.departmentId || undefined;
    // Both must be this company's (EmployeeService.create checks again).
    await this.employeeService.assertOwnTeamAndTitle(offer.companyId, departmentId, designationId);
    // A retry after a half-finished convert: the employee already exists, so link it.
    const earlier = await this.ctx.employees
      .createQueryBuilder('e')
      .innerJoin('e.user', 'u')
      .where('e.companyId = :cid', { cid: offer.companyId })
      .andWhere('LOWER(u.email) = :email', { email: String(app.email || '').toLowerCase() })
      .andWhere('e.isDeleted = false')
      .getOne();
    if (earlier) {
      offer.employeeId = earlier.id;
      await this.offers.save(offer);
      return { employeeId: earlier.id, offer, alreadyExisted: true };
    }
    const [firstName, ...rest] = String(app.fullName || 'New').trim().split(/\s+/);
    const employee = await this.employeeService.create({
      email: app.email,
      password: randomBytes(9).toString('base64url'),
      firstName,
      lastName: rest.join(' '),
      phone: app.phone,
      companyId: offer.companyId,
      employeeCode: dto.employeeCode,
      hireDate: offer.joiningDate as any,
      salary: String(Math.round(offer.annualCtc / 12)),
      designationId,
      departmentId,
      role: 'Employee',
    } as any);
    if (dto.reportingManagerId) {
      const mgr = await this.ctx.employee(user, dto.reportingManagerId);
      await this.ctx.employees.update({ id: employee.id }, { reportingManagerId: mgr.id, manager: employeeName(mgr) } as any);
    }
    offer.employeeId = employee.id;
    await this.offers.save(offer);
    return { employeeId: employee.id, offer };
  }
}
