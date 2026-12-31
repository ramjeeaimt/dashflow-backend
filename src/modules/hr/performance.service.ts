import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { PerformanceCycle, PerformanceGoal, PerformanceReview } from './hr.entities';
import { HrContext, employeeName, round2 } from './hr.common';
import { CycleDto, FinalizeReviewDto, GoalDto, ManagerReviewDto, SelfReviewDto } from './hr.dto';

@Injectable()
export class PerformanceService {
  constructor(
    private readonly ctx: HrContext,
    @InjectRepository(PerformanceCycle) private readonly cycles: Repository<PerformanceCycle>,
    @InjectRepository(PerformanceGoal) private readonly goals: Repository<PerformanceGoal>,
    @InjectRepository(PerformanceReview) private readonly reviews: Repository<PerformanceReview>,
  ) {}

  // ── Cycles ──────────────────────────────────────────────────────────────

  async listCycles(user: any) {
    const companyId = this.ctx.companyId(user);
    const rows = await this.cycles.find({ where: { companyId }, order: { periodStart: 'DESC' } });
    if (!rows.length) return [];
    const stats = await this.reviews.createQueryBuilder('r')
      .select('r.cycleId', 'cycleId').addSelect('r.status', 'status').addSelect('COUNT(*)', 'n')
      .where('r.cycleId IN (:...ids)', { ids: rows.map((c) => c.id) })
      .groupBy('r.cycleId').addGroupBy('r.status').getRawMany();
    return rows.map((c) => {
      const mine = stats.filter((s) => s.cycleId === c.id);
      const count = (st: string) => Number(mine.find((s) => s.status === st)?.n || 0);
      return { ...c, counts: { self_review: count('self_review'), manager_review: count('manager_review'), completed: count('completed') } };
    });
  }

  async saveCycle(user: any, dto: CycleDto, id?: string) {
    this.ctx.assertHr(user);
    if (dto.periodStart > dto.periodEnd) throw new BadRequestException('The period must start before it ends');
    const companyId = this.ctx.companyId(user);
    if (id) {
      const row = await this.cycleOrFail(user, id);
      return this.cycles.save(Object.assign(row, dto));
    }
    return this.cycles.save(this.cycles.create({ ...dto, companyId, status: 'draft' }));
  }

  private async cycleOrFail(user: any, id: string) {
    const row = await this.cycles.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Review cycle not found');
    this.ctx.assertSameCompany(user, row.companyId);
    return row;
  }

  /** Opens the cycle and creates a review for every active employee. */
  async launchCycle(user: any, id: string) {
    this.ctx.assertHr(user);
    const cycle = await this.cycleOrFail(user, id);
    if (cycle.status === 'closed') throw new BadRequestException('This cycle is closed');
    const emps = await this.ctx.employees.find({
      where: { companyId: cycle.companyId, isDeleted: false, status: In(['active', 'Active']) },
    });
    const existing = new Set((await this.reviews.find({ where: { cycleId: id }, select: ['employeeId'] })).map((r) => r.employeeId));
    const fresh = emps.filter((e) => !existing.has(e.id));
    if (fresh.length) {
      await this.reviews.save(fresh.map((e) => this.reviews.create({
        companyId: cycle.companyId, cycleId: id, employeeId: e.id,
        reviewerEmployeeId: e.reportingManagerId || null, status: 'self_review',
      })));
    }
    cycle.status = 'active';
    await this.cycles.save(cycle);
    await this.ctx.notifyUsers(cycle.companyId, fresh.map((e) => e.userId), `${cycle.name}: self review open`,
      `Please rate your performance for ${cycle.periodStart} to ${cycle.periodEnd}${cycle.dueDate ? ` by ${cycle.dueDate}` : ''}.`,
      { type: 'PERFORMANCE', cycleId: id }, 'both');
    return { ...cycle, created: fresh.length };
  }

  async closeCycle(user: any, id: string) {
    this.ctx.assertHr(user);
    const cycle = await this.cycleOrFail(user, id);
    cycle.status = 'closed';
    return this.cycles.save(cycle);
  }

  async cycleReviews(user: any, id: string) {
    this.ctx.assertHr(user);
    await this.cycleOrFail(user, id);
    const rows = await this.reviews.find({ where: { cycleId: id }, relations: ['employee', 'employee.user', 'employee.department'] });
    const reviewerIds = [...new Set(rows.map((r) => r.reviewerEmployeeId).filter(Boolean))] as string[];
    const reviewers = reviewerIds.length ? await this.ctx.employees.find({ where: { id: In(reviewerIds) }, relations: ['user'] }) : [];
    return rows
      .map((r) => ({
        ...r, employee: undefined,
        employeeName: employeeName(r.employee),
        employeeCode: r.employee?.employeeCode,
        department: r.employee?.department?.name || null,
        reviewerName: employeeName(reviewers.find((x) => x.id === r.reviewerEmployeeId) || null),
      }))
      .sort((a, b) => a.employeeName.localeCompare(b.employeeName));
  }

  // ── Goals ───────────────────────────────────────────────────────────────

  /** Owner, their manager, or HR. */
  private async canManageGoalsOf(user: any, employeeId: string) {
    const emp = await this.ctx.employee(user, employeeId);
    if (this.ctx.isHr(user)) return emp;
    const me = await this.ctx.meOrFail(user);
    if (me.id === emp.id || emp.reportingManagerId === me.id) return emp;
    throw new ForbiddenException('You cannot change these goals');
  }

  async listGoals(user: any, employeeId: string, cycleId?: string) {
    const emp = employeeId === 'me' ? await this.ctx.meOrFail(user) : await this.canManageGoalsOf(user, employeeId);
    return this.goals.find({
      where: { employeeId: emp.id, ...(cycleId ? { cycleId } : {}) },
      order: { createdAt: 'ASC' },
    });
  }

  async saveGoal(user: any, dto: GoalDto, id?: string) {
    if (id) {
      const row = await this.goals.findOne({ where: { id } });
      if (!row) throw new NotFoundException('Goal not found');
      const owner = await this.canManageGoalsOf(user, row.employeeId);
      const { employeeId, ...rest } = dto;
      // After the self review, progress is the manager's (or HR's) call, not the employee's.
      if (rest.progress !== undefined && rest.progress !== row.progress && row.cycleId && !this.ctx.isHr(user)) {
        const me = await this.ctx.me(user);
        if (me && me.id === owner.id) {
          const review = await this.reviews.findOne({ where: { cycleId: row.cycleId, employeeId: owner.id } });
          if (review && review.status !== 'self_review') {
            throw new ForbiddenException('Your self review is in. Your manager now confirms goal progress.');
          }
        }
      }
      Object.assign(row, rest);
      if (row.progress >= 100) row.status = 'done';
      return this.goals.save(row);
    }
    const emp = dto.employeeId ? await this.canManageGoalsOf(user, dto.employeeId) : await this.ctx.meOrFail(user);
    if (dto.cycleId) {
      const cycle = await this.cycles.findOne({ where: { id: dto.cycleId } });
      if (!cycle || cycle.companyId !== emp.companyId) throw new NotFoundException('Review cycle not found');
    }
    return this.goals.save(this.goals.create({ ...dto, employeeId: emp.id, companyId: emp.companyId }));
  }

  async deleteGoal(user: any, id: string) {
    const row = await this.goals.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Goal not found');
    await this.canManageGoalsOf(user, row.employeeId);
    await this.goals.remove(row);
    return { deleted: true };
  }

  // ── Reviews ─────────────────────────────────────────────────────────────

  private async withContext(rows: PerformanceReview[]) {
    if (!rows.length) return [];
    const cycleIds = [...new Set(rows.map((r) => r.cycleId))];
    const cycles = await this.cycles.find({ where: { id: In(cycleIds) } });
    const goals = await this.goals.find({ where: { employeeId: In(rows.map((r) => r.employeeId)), cycleId: In(cycleIds) } });
    return rows.map((r) => {
      const g = goals.filter((x) => x.employeeId === r.employeeId && x.cycleId === r.cycleId);
      const weight = g.reduce((s, x) => s + (x.weight || 0), 0);
      const goalScore = g.length
        ? round2(weight > 0 ? g.reduce((s, x) => s + x.progress * (x.weight || 0), 0) / weight : g.reduce((s, x) => s + x.progress, 0) / g.length)
        : null;
      return {
        ...r, employee: undefined,
        employeeName: employeeName(r.employee),
        cycle: cycles.find((c) => c.id === r.cycleId) || null,
        goals: g,
        goalScore,
      };
    });
  }

  async myReviews(user: any) {
    const me = await this.ctx.meOrFail(user);
    const rows = await this.reviews.find({ where: { employeeId: me.id }, relations: ['employee', 'employee.user'], order: { createdAt: 'DESC' } });
    // Ratings from the manager stay hidden until the review is complete
    return (await this.withContext(rows)).map((r) => r.status === 'completed' ? r : { ...r, managerRating: null, managerComments: null, finalRating: null, recommendedIncrementPercent: null });
  }

  async teamReviews(user: any) {
    const me = await this.ctx.meOrFail(user);
    const rows = await this.reviews.find({ where: { reviewerEmployeeId: me.id }, relations: ['employee', 'employee.user'], order: { createdAt: 'DESC' } });
    return this.withContext(rows);
  }

  private async reviewOrFail(id: string) {
    const row = await this.reviews.findOne({ where: { id }, relations: ['employee', 'employee.user'] });
    if (!row) throw new NotFoundException('Review not found');
    const cycle = await this.cycles.findOne({ where: { id: row.cycleId } });
    if (cycle?.status === 'closed') throw new BadRequestException('This review cycle is closed');
    return row;
  }

  async submitSelf(user: any, id: string, dto: SelfReviewDto) {
    const row = await this.reviewOrFail(id);
    const me = await this.ctx.meOrFail(user);
    if (row.employeeId !== me.id) throw new NotFoundException('Review not found');
    if (row.status !== 'self_review') throw new BadRequestException('Your self review was already submitted');
    Object.assign(row, { selfRating: dto.rating, selfComments: dto.comments, selfSubmittedAt: new Date(), status: 'manager_review' });
    await this.reviews.save(row);
    if (row.reviewerEmployeeId) {
      const mgr = await this.ctx.employees.findOne({ where: { id: row.reviewerEmployeeId } });
      await this.ctx.notifyUsers(row.companyId, [mgr?.userId], 'Review waiting for you',
        `${employeeName(me)} finished their self review.`, { type: 'PERFORMANCE', reviewId: row.id }, 'push');
    } else {
      await this.ctx.notifyHr(row.companyId, 'Review waiting for HR', `${employeeName(me)} finished their self review and has no reporting manager.`, { type: 'PERFORMANCE', reviewId: row.id });
    }
    return row;
  }

  async submitManager(user: any, id: string, dto: ManagerReviewDto) {
    const row = await this.reviewOrFail(id);
    this.ctx.assertSameCompany(user, row.companyId);
    const isHr = this.ctx.isHr(user);
    const me = await this.ctx.me(user);
    // Nobody rates themselves, HR included.
    if (me && row.employeeId === me.id) throw new ForbiddenException('You cannot write the manager review of your own review');
    if (!isHr && (!me || row.reviewerEmployeeId !== me.id)) throw new ForbiddenException('You are not the reviewer');
    if (row.status === 'completed') throw new BadRequestException('This review is already complete');
    // The employee's self review comes first. HR may skip it on purpose.
    if (row.status !== 'manager_review' && !(isHr && dto.skipSelfReview)) {
      throw new BadRequestException('Wait for the self review first' + (isHr ? ' (or choose to skip it)' : ''));
    }
    Object.assign(row, {
      managerRating: dto.rating,
      managerComments: dto.comments,
      recommendedIncrementPercent: dto.recommendedIncrementPercent ?? row.recommendedIncrementPercent,
      finalRating: dto.rating,
      managerSubmittedAt: new Date(),
      status: 'completed',
    });
    await this.reviews.save(row);
    await this.ctx.notifyEmployee(row.employee, 'Your review is complete', 'Your performance review has been completed. Open Performance to see it.', { type: 'PERFORMANCE', reviewId: row.id }, 'push');
    return row;
  }

  async finalize(user: any, id: string, dto: FinalizeReviewDto) {
    this.ctx.assertHr(user);
    // Same checks as the other review steps: a closed cycle stays as it is.
    const row = await this.reviewOrFail(id);
    this.ctx.assertSameCompany(user, row.companyId);
    const me = await this.ctx.me(user);
    if (me && row.employeeId === me.id) throw new ForbiddenException('You cannot set the final rating of your own review');
    const changed = row.finalRating !== dto.finalRating || row.status !== 'completed';
    row.finalRating = dto.finalRating;
    if (dto.recommendedIncrementPercent !== undefined) row.recommendedIncrementPercent = dto.recommendedIncrementPercent;
    row.status = 'completed';
    const saved = await this.reviews.save(row);
    if (changed) {
      await this.ctx.notifyEmployee(row.employee, 'Your review is final', 'HR has set the final rating of your performance review. Open Performance to see it.', { type: 'PERFORMANCE', reviewId: row.id }, 'push');
    }
    return saved;
  }
}
