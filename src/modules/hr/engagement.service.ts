import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { createHash, createHmac } from 'crypto';
import {
  Announcement,
  HelpdeskTicket,
  Survey,
  SurveyResponse,
  TrainingCourse,
  TrainingEnrollment,
} from './hr.entities';
import { HrContext, employeeName, todayIst } from './hr.common';
import {
  AnnouncementDto,
  CourseDto,
  EnrollDto,
  EnrollmentProgressDto,
  SurveyAnswerDto,
  SurveyDto,
  SurveyStatusDto,
  TicketCommentDto,
  TicketDto,
  TicketUpdateDto,
} from './hr.dto';

@Injectable()
export class EngagementService {
  constructor(
    private readonly ctx: HrContext,
    @InjectRepository(Announcement) private readonly announcements: Repository<Announcement>,
    @InjectRepository(TrainingCourse) private readonly courses: Repository<TrainingCourse>,
    @InjectRepository(TrainingEnrollment) private readonly enrollments: Repository<TrainingEnrollment>,
    @InjectRepository(Survey) private readonly surveys: Repository<Survey>,
    @InjectRepository(SurveyResponse) private readonly responses: Repository<SurveyResponse>,
    @InjectRepository(HelpdeskTicket) private readonly tickets: Repository<HelpdeskTicket>,
  ) {}

  // ── Announcements ───────────────────────────────────────────────────────

  /** What the caller may read: everyone's posts plus their department's. */
  async feed(user: any) {
    const companyId = this.ctx.companyId(user);
    const isHr = this.ctx.isHr(user);
    const me = await this.ctx.me(user);
    const today = todayIst();
    const rows = await this.announcements.find({ where: { companyId }, order: { pinned: 'DESC', createdAt: 'DESC' }, take: 200 });
    return rows.filter((a) => {
      if (isHr) return true;
      if (a.expiresOn && a.expiresOn < today) return false;
      return !a.departmentIds?.length || (me?.departmentId && a.departmentIds.includes(me.departmentId));
    });
  }

  async saveAnnouncement(user: any, dto: AnnouncementDto, id?: string) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    const { notify, ...data } = dto;
    let row: Announcement;
    if (id) {
      const found = await this.announcements.findOne({ where: { id } });
      if (!found) throw new NotFoundException('Announcement not found');
      this.ctx.assertSameCompany(user, found.companyId);
      row = await this.announcements.save(Object.assign(found, data, { departmentIds: data.departmentIds || [] }));
    } else {
      row = await this.announcements.save(this.announcements.create({
        ...data, departmentIds: data.departmentIds || [], companyId, createdByName: this.ctx.actorName(user),
      }));
    }
    if (notify) {
      const where: any = { companyId, isDeleted: false, status: In(['active', 'Active']) };
      if (row.departmentIds.length) where.departmentId = In(row.departmentIds);
      const emps = await this.ctx.employees.find({ where, select: ['id', 'userId'] });
      await this.ctx.notifyUsers(companyId, emps.map((e) => e.userId), `📢 ${row.title}`,
        row.body.replace(/\s+/g, ' ').slice(0, 240), { type: 'ANNOUNCEMENT', id: row.id }, row.category === 'urgent' ? 'both' : 'push');
    }
    return row;
  }

  async deleteAnnouncement(user: any, id: string) {
    this.ctx.assertHr(user);
    const row = await this.announcements.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Announcement not found');
    this.ctx.assertSameCompany(user, row.companyId);
    await this.announcements.remove(row);
    return { deleted: true };
  }

  // ── Training ────────────────────────────────────────────────────────────

  async listCourses(user: any) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    const rows = await this.courses.find({ where: { companyId }, order: { createdAt: 'DESC' } });
    if (!rows.length) return [];
    const stats = await this.enrollments.createQueryBuilder('e')
      .select('e.courseId', 'courseId').addSelect('e.status', 'status').addSelect('COUNT(*)', 'n')
      .where('e.courseId IN (:...ids)', { ids: rows.map((r) => r.id) })
      .groupBy('e.courseId').addGroupBy('e.status').getRawMany();
    return rows.map((c) => {
      const mine = stats.filter((s) => s.courseId === c.id);
      const n = (st: string) => Number(mine.find((s) => s.status === st)?.n || 0);
      const total = n('assigned') + n('in_progress') + n('completed');
      return { ...c, enrolled: total, completed: n('completed'), inProgress: n('in_progress') };
    });
  }

  async saveCourse(user: any, dto: CourseDto, id?: string) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    if (id) {
      const row = await this.courses.findOne({ where: { id } });
      if (!row) throw new NotFoundException('Course not found');
      this.ctx.assertSameCompany(user, row.companyId);
      return this.courses.save(Object.assign(row, dto));
    }
    return this.courses.save(this.courses.create({ ...dto, companyId }));
  }

  async enroll(user: any, courseId: string, dto: EnrollDto) {
    this.ctx.assertHr(user);
    const course = await this.courses.findOne({ where: { id: courseId } });
    if (!course) throw new NotFoundException('Course not found');
    this.ctx.assertSameCompany(user, course.companyId);
    const where: any = { companyId: course.companyId, isDeleted: false, status: In(['active', 'Active']) };
    if (!dto.all) {
      if (!dto.employeeIds?.length) throw new BadRequestException('Choose who should take this course');
      where.id = In(dto.employeeIds);
    }
    const emps = await this.ctx.employees.find({ where });
    const existing = new Set((await this.enrollments.find({ where: { courseId }, select: ['employeeId'] })).map((e) => e.employeeId));
    const fresh = emps.filter((e) => !existing.has(e.id));
    if (fresh.length) {
      await this.enrollments.save(fresh.map((e) => this.enrollments.create({ companyId: course.companyId, courseId, employeeId: e.id })));
      await this.ctx.notifyUsers(course.companyId, fresh.map((e) => e.userId), `New training: ${course.title}`,
        `${course.mandatory ? 'Mandatory course' : 'Course'} assigned to you${course.dueDate ? `, due ${course.dueDate}` : ''}.`,
        { type: 'TRAINING', courseId }, 'push');
    }
    return { enrolled: fresh.length, alreadyEnrolled: emps.length - fresh.length };
  }

  async courseEnrollments(user: any, courseId: string) {
    this.ctx.assertHr(user);
    const course = await this.courses.findOne({ where: { id: courseId } });
    if (!course) throw new NotFoundException('Course not found');
    this.ctx.assertSameCompany(user, course.companyId);
    const rows = await this.enrollments.find({ where: { courseId }, relations: ['employee', 'employee.user'], order: { createdAt: 'ASC' } });
    return rows.map((r) => ({ ...r, employee: undefined, employeeName: employeeName(r.employee) }));
  }

  async myTraining(user: any) {
    const me = await this.ctx.meOrFail(user);
    const rows = await this.enrollments.find({ where: { employeeId: me.id }, order: { createdAt: 'DESC' } });
    if (!rows.length) return [];
    const courses = await this.courses.find({ where: { id: In(rows.map((r) => r.courseId)) } });
    return rows.map((r) => ({ ...r, course: courses.find((c) => c.id === r.courseId) || null })).filter((r) => r.course);
  }

  async updateMyTraining(user: any, id: string, dto: EnrollmentProgressDto) {
    const me = await this.ctx.meOrFail(user);
    const row = await this.enrollments.findOne({ where: { id, employeeId: me.id } });
    if (!row) throw new NotFoundException('Course not found');
    row.status = dto.status;
    if (dto.feedback !== undefined) row.feedback = dto.feedback;
    row.completedAt = dto.status === 'completed' ? new Date() : null;
    return this.enrollments.save(row);
  }

  // ── Surveys / eNPS ──────────────────────────────────────────────────────

  /**
   * Blocks repeat answers without saying who answered: a keyed hash, so the
   * user list alone cannot turn a key back into a person.
   */
  private respondentKey(surveyId: string, userId: string) {
    const secret = (process.env.SURVEY_KEY_SECRET || process.env.JWT_SECRET || '').trim();
    if (!secret) return this.oldRespondentKey(surveyId, userId);
    return createHmac('sha256', secret).update(`${surveyId}:${userId}`).digest('hex');
  }

  /** The key answers were saved under before the keyed hash (still checked for repeats). */
  private oldRespondentKey(surveyId: string, userId: string) {
    return createHash('sha256').update(`${surveyId}:${userId}`).digest('hex');
  }

  private bothKeys(surveyId: string, userId: string) {
    return [...new Set([this.respondentKey(surveyId, userId), this.oldRespondentKey(surveyId, userId)])];
  }

  async listSurveys(user: any) {
    const companyId = this.ctx.companyId(user);
    const isHr = this.ctx.isHr(user);
    const rows = await this.surveys.find({ where: { companyId, ...(isHr ? {} : { status: 'open' }) }, order: { createdAt: 'DESC' } });
    if (!rows.length) return [];
    const counts = await this.responses.createQueryBuilder('r')
      .select('r.surveyId', 'surveyId').addSelect('COUNT(*)', 'n')
      .where('r.surveyId IN (:...ids)', { ids: rows.map((s) => s.id) })
      .groupBy('r.surveyId').getRawMany();
    const answered = new Set(
      (await this.responses.find({ where: { surveyId: In(rows.map((s) => s.id)), respondentKey: In(rows.flatMap((s) => this.bothKeys(s.id, user.id))) } }))
        .map((r) => r.surveyId),
    );
    const today = todayIst();
    return rows
      .filter((s) => isHr || !s.closesOn || s.closesOn >= today)
      .map((s) => ({ ...s, responses: isHr ? Number(counts.find((c) => c.surveyId === s.id)?.n || 0) : undefined, answered: answered.has(s.id) }));
  }

  async saveSurvey(user: any, dto: SurveyDto, id?: string) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    const ids = dto.questions.map((q) => q.id);
    if (new Set(ids).size !== ids.length) throw new BadRequestException('Question ids must be unique');
    for (const q of dto.questions) {
      if (q.type === 'choice' && (!q.options || q.options.length < 2)) throw new BadRequestException(`"${q.text}" needs at least two options`);
    }
    if (id) {
      const row = await this.surveys.findOne({ where: { id } });
      if (!row) throw new NotFoundException('Survey not found');
      this.ctx.assertSameCompany(user, row.companyId);
      if (row.status !== 'draft') throw new BadRequestException('Only a draft survey can be edited');
      return this.surveys.save(Object.assign(row, dto));
    }
    return this.surveys.save(this.surveys.create({ ...dto, companyId, status: 'draft' }));
  }

  async setSurveyStatus(user: any, id: string, dto: SurveyStatusDto) {
    this.ctx.assertHr(user);
    const row = await this.surveys.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Survey not found');
    this.ctx.assertSameCompany(user, row.companyId);
    if (!row.questions?.length) throw new BadRequestException('Add questions first');
    const wasDraft = row.status === 'draft';
    row.status = dto.status;
    await this.surveys.save(row);
    if (wasDraft && dto.status === 'open') {
      const emps = await this.ctx.employees.find({ where: { companyId: row.companyId, isDeleted: false, status: In(['active', 'Active']) }, select: ['id', 'userId'] });
      await this.ctx.notifyUsers(row.companyId, emps.map((e) => e.userId), `Survey: ${row.title}`,
        `${row.anonymous ? 'Anonymous survey' : 'Survey'}, takes a minute. Your answers help us improve.`, { type: 'SURVEY', id: row.id }, 'push');
    }
    return row;
  }

  async answer(user: any, id: string, dto: SurveyAnswerDto) {
    const row = await this.surveys.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Survey not found');
    this.ctx.assertSameCompany(user, row.companyId);
    if (row.status !== 'open' || (row.closesOn && row.closesOn < todayIst())) throw new BadRequestException('This survey is closed');
    const key = this.respondentKey(id, user.id);
    if (await this.responses.findOne({ where: { surveyId: id, respondentKey: In(this.bothKeys(id, user.id)) } })) throw new ConflictException('You already answered this survey');
    const clean: Record<string, any> = {};
    for (const q of row.questions) {
      const v = dto.answers?.[q.id];
      if (v === undefined || v === null || v === '') continue;
      if (q.type === 'enps') {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0 || n > 10) throw new BadRequestException(`"${q.text}" needs a score from 0 to 10`);
        clean[q.id] = n;
      } else if (q.type === 'rating') {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1 || n > 5) throw new BadRequestException(`"${q.text}" needs a rating from 1 to 5`);
        clean[q.id] = n;
      } else if (q.type === 'choice') {
        if (!q.options.includes(v)) throw new BadRequestException(`Pick one of the options for "${q.text}"`);
        clean[q.id] = v;
      } else {
        clean[q.id] = String(v).slice(0, 3000);
      }
    }
    if (!Object.keys(clean).length) throw new BadRequestException('Answer at least one question');
    const me = row.anonymous ? null : await this.ctx.me(user);
    await this.responses.save(this.responses.create({ companyId: row.companyId, surveyId: id, respondentKey: key, employeeId: me?.id || null, answers: clean }));
    return { ok: true };
  }

  async results(user: any, id: string) {
    this.ctx.assertHr(user);
    const row = await this.surveys.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Survey not found');
    this.ctx.assertSameCompany(user, row.companyId);
    const resp = await this.responses.find({ where: { surveyId: id }, order: { createdAt: 'ASC' } });
    // Anonymous results are only shown once enough people answered to hide who said what
    // 5, not 3: in a small team three answers are easy to match to people.
    const minForAnonymous = 5;
    const hidden = row.anonymous && resp.length < minForAnonymous;
    const questions = row.questions.map((q) => {
      const vals = resp.map((r) => r.answers?.[q.id]).filter((v) => v !== undefined);
      if (hidden) return { ...q, answered: vals.length };
      if (q.type === 'enps') {
        const promoters = vals.filter((v) => v >= 9).length;
        const detractors = vals.filter((v) => v <= 6).length;
        return {
          ...q, answered: vals.length,
          enps: vals.length ? Math.round(((promoters - detractors) / vals.length) * 100) : null,
          promoters, passives: vals.length - promoters - detractors, detractors,
          distribution: Array.from({ length: 11 }, (_, i) => vals.filter((v) => v === i).length),
        };
      }
      if (q.type === 'rating') {
        return {
          ...q, answered: vals.length,
          average: vals.length ? Math.round((vals.reduce((s, v) => s + v, 0) / vals.length) * 10) / 10 : null,
          distribution: [1, 2, 3, 4, 5].map((n) => vals.filter((v) => v === n).length),
        };
      }
      if (q.type === 'choice') {
        return { ...q, answered: vals.length, counts: (q.options || []).map((o: string) => ({ option: o, count: vals.filter((v) => v === o).length })) };
      }
      // Anonymous comments in no particular order, so answer times give nobody away.
      const comments = vals.slice(-200);
      if (row.anonymous) comments.sort(() => Math.random() - 0.5);
      return { ...q, answered: vals.length, comments };
    });
    return { survey: row, responses: resp.length, hidden, minForAnonymous, questions };
  }

  // ── Helpdesk ────────────────────────────────────────────────────────────

  async raiseTicket(user: any, dto: TicketDto) {
    const me = await this.ctx.meOrFail(user);
    const row = await this.tickets.save(this.tickets.create({ ...dto, companyId: me.companyId, employeeId: me.id, comments: [] }));
    await this.ctx.notifyHr(me.companyId, `HR ticket: ${dto.subject}`, `${employeeName(me)} raised a ${dto.category} ticket.`, { type: 'HELPDESK', id: row.id });
    return row;
  }

  async myTickets(user: any) {
    const me = await this.ctx.meOrFail(user);
    return this.tickets.find({ where: { employeeId: me.id }, order: { updatedAt: 'DESC' } });
  }

  async listTickets(user: any, status?: string) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    const rows = await this.tickets.find({
      where: { companyId, ...(status ? { status } : {}) },
      relations: ['employee', 'employee.user'],
      order: { updatedAt: 'DESC' },
      take: 500,
    });
    return rows.map((t) => ({ ...t, employee: undefined, employeeName: employeeName(t.employee) }));
  }

  private async ticketFor(user: any, id: string) {
    const row = await this.tickets.findOne({ where: { id }, relations: ['employee', 'employee.user'] });
    if (!row) throw new NotFoundException('Ticket not found');
    this.ctx.assertSameCompany(user, row.companyId);
    const isHr = this.ctx.isHr(user);
    if (!isHr) {
      const me = await this.ctx.meOrFail(user);
      if (me.id !== row.employeeId) throw new NotFoundException('Ticket not found');
    }
    return { row, isHr };
  }

  async commentTicket(user: any, id: string, dto: TicketCommentDto) {
    const { row, isHr } = await this.ticketFor(user, id);
    if (row.status === 'closed') throw new BadRequestException('This ticket is closed');
    row.comments = [...(row.comments || []), { authorName: this.ctx.actorName(user), fromHr: isHr && row.employee?.userId !== user.id, text: dto.text, at: new Date().toISOString() }];
    if (isHr && row.status === 'open') row.status = 'in_progress';
    if (!isHr && row.status === 'resolved') row.status = 'open';
    await this.tickets.save(row);
    if (isHr && row.employee?.userId !== user.id) {
      await this.ctx.notifyEmployee(row.employee, `Reply on: ${row.subject}`, dto.text.slice(0, 200), { type: 'HELPDESK', id: row.id }, 'push');
    } else {
      await this.ctx.notifyHr(row.companyId, `Reply on ticket: ${row.subject}`, dto.text.slice(0, 200), { type: 'HELPDESK', id: row.id });
    }
    return { ...row, employee: undefined, employeeName: employeeName(row.employee) };
  }

  async updateTicket(user: any, id: string, dto: TicketUpdateDto) {
    const { row, isHr } = await this.ticketFor(user, id);
    if (!isHr) {
      // Employees may only close their own ticket
      if (dto.status !== 'closed' || dto.assigneeName || dto.priority) throw new BadRequestException('Only HR can change this');
    }
    Object.assign(row, dto);
    if (dto.status === 'resolved') row.resolvedAt = new Date();
    await this.tickets.save(row);
    if (isHr && dto.status === 'resolved') {
      await this.ctx.notifyEmployee(row.employee, `Ticket resolved: ${row.subject}`, 'HR marked your ticket as resolved. Reply if you still need help.', { type: 'HELPDESK', id: row.id }, 'push');
    }
    return { ...row, employee: undefined, employeeName: employeeName(row.employee) };
  }
}
