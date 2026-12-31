import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Job } from './entities/job.entity';
import { Application, ApplicationStatus } from './entities/application.entity';
import { JobMessage } from './entities/message.entity';
import { NotificationsService } from '../notifications/notifications.service';

/**
 * Who is asking. `platform`: sees and manages every job. Otherwise only the
 * jobs of `companyId`. Jobs with no company (old careers-site jobs) belong
 * to the platform.
 */
export type JobScope = { platform: boolean; companyId: string | null };

const APPLICATION_STATUSES: ApplicationStatus[] = [
  'PENDING', 'REVIEWED', 'SHORTLISTED', 'REJECTED', 'CALL DONE', 'INTERVIEW DONE', 'GOOGLE MEET DONE', 'SELECTED',
];

/** Fields a job form may set. Anything else in the body is ignored. */
const JOB_FIELDS = [
  'title', 'department', 'location', 'type', 'experience', 'description', 'slug',
  'responsibilities', 'requirements', 'applicationStartDate', 'applicationEndDate', 'isActive',
] as const;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const text = (v: any, max: number) => (v === undefined || v === null ? undefined : String(v).trim().slice(0, max));

function pickJobFields(data: any): Partial<Job> {
  const out: any = {};
  for (const key of JOB_FIELDS) {
    if (data?.[key] === undefined) continue;
    const v = data[key];
    if (key === 'isActive') out[key] = v === true || v === 'true';
    else if (key === 'responsibilities' || key === 'requirements') {
      out[key] = Array.isArray(v) ? v.map((x: any) => String(x).slice(0, 1000)).slice(0, 50) : null;
    } else if (key === 'applicationStartDate' || key === 'applicationEndDate') {
      const d = v ? new Date(v) : null;
      if (d && Number.isNaN(d.getTime())) throw new BadRequestException(`${key} is not a date`);
      out[key] = d;
    } else out[key] = text(v, key === 'description' ? 20000 : 200);
  }
  return out;
}

@Injectable()
export class JobsService {
  constructor(
    @InjectRepository(Job) private jobsRepo: Repository<Job>,
    @InjectRepository(Application) private appsRepo: Repository<Application>,
    @InjectRepository(JobMessage) private msgsRepo: Repository<JobMessage>,
    private readonly notifications: NotificationsService,
  ) {}

  private readonly logger = new Logger(JobsService.name);

  // Jobs
  createJob(data: Partial<Job>, scope: JobScope) {
    const fields = pickJobFields(data);
    if (!fields.title) throw new BadRequestException('Give the job a title');
    const job = this.jobsRepo.create({
      ...fields,
      companyId: scope.platform ? ((data as any)?.companyId ?? null) : scope.companyId,
    });
    return this.jobsRepo.save(job);
  }

  /** Signed-in list: own company's jobs (platform: all). Public: open jobs only. */
  async listJobs(filter?: any, scope?: JobScope) {
    const page = parseInt(filter?.page) || 1;
    const limit = parseInt(filter?.limit) || 10;
    const skip = (page - 1) * limit;

    const where: any = scope
      ? scope.platform
        ? {}
        : { companyId: scope.companyId ?? '00000000-0000-0000-0000-000000000000' }
      : { isActive: true };
    const [jobs, total] = await this.jobsRepo.findAndCount({
      where,
      order: { createdAt: 'DESC' },
      skip,
      take: limit,
    });

    return {
      jobs,
      total,
      page,
      limit,
      pages: Math.ceil(total / limit),
    };
  }

  async getJob(id: string, scope?: JobScope) {
    const job = await this.jobsRepo.findOne({ where: { id } });
    if (!job) throw new NotFoundException('Job not found');
    if (scope) this.assertOwns(job, scope);
    else if (!job.isActive) throw new NotFoundException('Job not found');
    return job;
  }

  private assertOwns(job: Job, scope: JobScope) {
    if (scope.platform) return;
    if (!job.companyId || job.companyId !== scope.companyId) {
      throw new ForbiddenException('This job belongs to another company.');
    }
  }

  // Applications
  /**
   * One application per person per job. `publicForm`: from the careers site,
   * so the job must be open and still taking applications.
   */
  async createApplication(jobId: string, data: Partial<Application>, publicForm = false) {
    const job = await this.jobsRepo.findOne({ where: { id: jobId } });
    if (!job) throw new NotFoundException('Job not found');
    if (publicForm) {
      if (!job.isActive) throw new NotFoundException('Job not found');
      if (job.applicationEndDate && new Date(job.applicationEndDate).getTime() < Date.now()) {
        throw new BadRequestException('Applications for this job are closed');
      }
    }
    const fullName = text(data?.fullName, 120);
    const email = text(data?.email, 200)?.toLowerCase();
    if (!fullName) throw new BadRequestException('Your name is required');
    if (!email || !EMAIL.test(email)) throw new BadRequestException('A valid email is required');
    const phone = text(data?.phone, 20);
    if (phone && !/^[+\d][\d\s()-]{5,19}$/.test(phone)) throw new BadRequestException('The phone number does not look right');
    const already = await this.appsRepo
      .createQueryBuilder('a')
      .where('a.jobId = :jobId', { jobId })
      .andWhere('LOWER(a.email) = :email', { email })
      .getCount();
    if (already) throw new ConflictException('You have already applied for this job');
    const app = this.appsRepo.create({
      fullName,
      email,
      phone,
      experience: text(data?.experience, 120),
      location: text(data?.location, 120),
      job,
      jobId,
    });
    const saved = await this.appsRepo.save(app);
    // Jobs from the public careers site have no company, so nobody to tell.
    if (job.companyId) {
      this.notifications
        .send({
          title: 'New job application',
          message: `A new application came in for ${job.title || 'a job opening'}.`,
          type: 'push',
          recipientFilter: 'admin',
          companyId: job.companyId,
          metadata: { type: 'JOB_APPLICATION', jobId, applicationId: saved.id },
        })
        .catch((err) => this.logger.warn(`Application notification failed: ${err?.message}`));
    }
    return saved;
  }

  async listApplications(filter: any, scope: JobScope) {
    const page = parseInt(filter?.page) || 1;
    const limit = parseInt(filter?.limit) || 10;
    const skip = (page - 1) * limit;

    const qb = this.appsRepo.createQueryBuilder('app')
      .leftJoinAndSelect('app.job', 'job')
      .orderBy('app.createdAt', 'DESC');
    if (!scope.platform) {
      qb.andWhere('job.companyId = :companyId', {
        companyId: scope.companyId ?? '00000000-0000-0000-0000-000000000000',
      });
    }
    
    if (filter?.jobId) qb.andWhere('app.jobId = :jobId', { jobId: filter.jobId });
    if (filter?.status && filter?.status !== 'ALL') qb.andWhere('UPPER(app.status) = :status', { status: filter.status.toUpperCase() });

    const [applications, total] = await qb
      .skip(skip)
      .take(limit)
      .getManyAndCount();

    return {
      applications,
      total,
      page,
      limit,
      pages: Math.ceil(total / limit),
    };
  }

  async updateApplicationStatus(id: string, status: string, scope: JobScope) {
    const app = await this.appsRepo.findOne({ where: { id }, relations: ['job'] });
    if (!app) throw new NotFoundException('Application not found');
    if (app.job) this.assertOwns(app.job, scope);
    else if (!scope.platform) throw new ForbiddenException('This application belongs to another company.');
    const value = String(status || '').trim().toUpperCase().replace(/_/g, ' ') as ApplicationStatus;
    if (!APPLICATION_STATUSES.includes(value)) {
      throw new BadRequestException(`Unknown status. Use one of: ${APPLICATION_STATUSES.join(', ')}`);
    }
    app.status = value;
    return this.appsRepo.save(app);
  }

  /**
   * A job with applications is closed, not deleted: the hiring pipeline
   * (interviews, feedback, offers) still points at those applications.
   */
  async deleteJob(id: string, scope: JobScope) {
    const job = await this.getJob(id, scope);
    const applications = await this.appsRepo.count({ where: { jobId: job.id } });
    if (applications) {
      job.isActive = false;
      await this.jobsRepo.save(job);
      return { closed: true, deleted: false, applications, message: `The job has ${applications} application(s), so it was closed instead of deleted.` };
    }
    await this.jobsRepo.remove(job);
    return { deleted: true };
  }

  async updateJob(id: string, data: Partial<Job>, scope: JobScope) {
    const job = await this.getJob(id, scope);
    // Never move a job to another company or change its id from the body.
    const rest = pickJobFields(data);
    Object.assign(job, rest);
    if (scope.platform && data && 'companyId' in data) job.companyId = (data as any).companyId ?? null;
    return this.jobsRepo.save(job);
  }

  // Messages
  async createMessage(data: Partial<JobMessage>, scope: JobScope) {
    const jobId = (data as any)?.jobId ? String((data as any).jobId) : null;
    if (jobId) await this.getJob(jobId, scope);
    else if (!scope.platform) throw new BadRequestException('Choose the job this message is about');
    const fromEmail = text((data as any)?.fromEmail, 200);
    const subject = text((data as any)?.subject, 200);
    const body = text((data as any)?.body, 20000);
    if (!fromEmail || !subject || !body) throw new BadRequestException('From, subject and message are required');
    const m = this.msgsRepo.create({ jobId, fromEmail, subject, body } as any);
    return this.msgsRepo.save(m);
  }

  async listMessages(filter: any, scope: JobScope) {
    if (filter?.jobId) await this.getJob(String(filter.jobId), scope);
    else if (!scope.platform) return [];
    const qb = this.msgsRepo.createQueryBuilder('m').orderBy('m.createdAt', 'DESC');
    if (filter?.jobId) qb.andWhere('m.jobId = :jobId', { jobId: filter.jobId });
    return qb.getMany();
  }
}
