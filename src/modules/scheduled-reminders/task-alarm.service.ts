import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { Task } from '../projects/entities/task.entity';
import { NotificationsService } from '../notifications/notifications.service';

/** How often a still-open task is allowed to ring again (first hour overdue). */
const INTERVAL_MS = 2 * 60 * 1000;

/**
 * Back-off: overdue under 1 hour rings every 2 minutes, under a day every
 * 15 minutes, after that every hour. After STOP_AFTER_DAYS overdue it stops
 * ringing (the task stays overdue in the app and the daily reminder).
 */
const BACKOFF: Array<{ overdueUnderMs: number; everyMs: number }> = [
  { overdueUnderMs: 60 * 60 * 1000, everyMs: INTERVAL_MS },
  { overdueUnderMs: 24 * 60 * 60 * 1000, everyMs: 15 * 60 * 1000 },
];
const LATE_INTERVAL_MS = 60 * 60 * 1000;
const STOP_AFTER_DAYS = 7;

/** No ringing between 22:00 and 08:00 India time. */
const QUIET_START_HOUR = 22;
const QUIET_END_HOUR = 8;

function istHourNow(): number {
  return new Date(Date.now() + 330 * 60 * 1000).getUTCHours();
}

export function inQuietHours(): boolean {
  const h = istHourNow();
  return h >= QUIET_START_HOUR || h < QUIET_END_HOUR;
}

/** How long this task waits between rings, by how overdue it is. */
function ringInterval(deadline: Date | string, now = Date.now()): number {
  const late = now - new Date(deadline).getTime();
  for (const step of BACKOFF) if (late < step.overdueUnderMs) return step.everyMs;
  return LATE_INTERVAL_MS;
}

/** Statuses that mean the work is finished, including words older clients save. */
const FINISHED = [
  'done',
  'completed',
  'complete',
  'closed',
  'resolved',
  'cancelled',
  'canceled',
  'archived',
];

/**
 * Rings the assignee of every due, unfinished task until it is finished.
 * One popup per person (not one per task) so a backlog cannot stack alarms.
 * The phone loops the sound; this job brings the popup back if they dismiss
 * it without finishing, and a task save stops it immediately.
 */
@Injectable()
export class TaskAlarmService {
  private readonly logger = new Logger(TaskAlarmService.name);
  private tickingSince = 0;

  constructor(
    @InjectRepository(Task)
    private readonly taskRepo: Repository<Task>,
    private readonly notifications: NotificationsService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE, { name: 'task-alarms' })
  async runScheduled(): Promise<void> {
    await this.tick();
  }

  /** One pass. Safe to call from the scheduler and from the Vercel cron URL. */
  async tick(): Promise<{ reminded: number; stopped: number; skipped?: boolean }> {
    if (this.tickingSince && Date.now() - this.tickingSince < 50_000) {
      return { reminded: 0, stopped: 0, skipped: true };
    }
    this.tickingSince = Date.now();
    try {
      // Quiet hours: ring nobody (the stale pass below stops open alarms).
      const dueRows = inQuietHours()
        ? []
        : await this.taskRepo
            .createQueryBuilder('task')
            .innerJoin('task.assignee', 'assignee')
            .select('assignee.userId', 'userId')
            .where('task.deadline IS NOT NULL')
            .andWhere('task.deadline <= :now', { now: new Date() })
            .andWhere('task.deadline >= :oldest', { oldest: this.oldest() })
            .andWhere('LOWER(task.status) NOT IN (:...done)', { done: FINISHED })
            .andWhere('(assignee.isDeleted = false OR assignee.isDeleted IS NULL)')
            .andWhere("LOWER(COALESCE(assignee.status, 'active')) = 'active'")
            .andWhere('assignee.userId IS NOT NULL')
            .andWhere(this.readySql(), this.readyParams())
            .orderBy('task.lastReminderAt', 'ASC')
            .limit(200)
            .getRawMany();

      const dueUsers: string[] = [];
      const seen = new Set<string>();
      for (const row of dueRows) {
        const userId = this.userIdOf(row);
        if (!userId || seen.has(userId)) continue;
        seen.add(userId);
        dueUsers.push(userId);
        if (dueUsers.length >= 40) break;
      }

      let reminded = 0;
      for (const userId of dueUsers) {
        if (await this.syncUser(userId, false)) reminded++;
      }

      const staleRows = await this.taskRepo
        .createQueryBuilder('task')
        .select('task.reminderUserId', 'userId')
        .where('task.reminderUserId IS NOT NULL')
        .distinct(true)
        .limit(40)
        .getRawMany();
      const staleIds = [...new Set(staleRows.map((r) => this.userIdOf(r)).filter((id): id is string => !!id))];

      // One query for which of them still have something due (was one per person).
      const stillDue = new Set<string>();
      if (staleIds.length && !inQuietHours()) {
        const dueNow = await this.dueQuery()
          .select('assignee.userId', 'userId')
          .andWhere('assignee.userId IN (:...staleIds)', { staleIds })
          .distinct(true)
          .getRawMany();
        for (const r of dueNow) {
          const id = this.userIdOf(r);
          if (id) stillDue.add(id);
        }
      }

      let stopped = 0;
      for (const userId of staleIds) {
        if (stillDue.has(userId)) continue;
        if (await this.stopUser(userId)) stopped++;
      }

      if (reminded || stopped) {
        this.logger.log(`Task alarms: rang ${reminded}, stopped ${stopped}.`);
      }
      return { reminded, stopped };
    } catch (err) {
      this.logger.error(`Task alarm tick failed: ${err?.message}`, err?.stack);
      return { reminded: 0, stopped: 0 };
    } finally {
      this.tickingSince = 0;
    }
  }

  /** Called when a task is created, edited, finished, reassigned, or deleted. */
  async onTaskChanged(userIds: Array<string | null | undefined>): Promise<void> {
    const unique = [...new Set(userIds.filter((id): id is string => !!id))];
    for (const userId of unique) {
      try {
        await this.syncUser(userId, true);
      } catch (err) {
        this.logger.error(`Task alarm sync failed for ${userId}: ${err?.message}`);
      }
    }
  }

  /** What the phone should be ringing for right now. */
  async summary(userId: string) {
    const tasks = await this.dueTasks(userId);
    if (!tasks.length) {
      return { active: false, count: 0, taskId: null, taskIds: [], title: '', body: '', sentAt: Date.now() };
    }
    const payload = this.payload(tasks);
    return { active: true, ...payload, sentAt: Date.now() };
  }

  private async syncUser(userId: string, force: boolean): Promise<boolean> {
    const tasks = await this.dueTasks(userId);
    if (!tasks.length) {
      await this.stopUser(userId);
      return false;
    }

    const now = Date.now();
    const dueForPing = tasks.some(
      (task) =>
        !task.lastReminderAt ||
        new Date(task.lastReminderAt).getTime() <= now - ringInterval(task.deadline, now),
    );
    if (!force && !dueForPing) return false;

    const inbox =
      force ||
      tasks.some(
        (task) =>
          !task.lastReminderAt || Date.now() - new Date(task.lastReminderAt).getTime() > 15 * 60 * 1000,
      );

    const ids = tasks.map((task) => task.id);
    if (!force) {
      const claim = await this.taskRepo
        .createQueryBuilder()
        .update(Task)
        .set({ lastReminderAt: new Date(), reminderUserId: userId })
        .where('id IN (:...ids)', { ids })
        .andWhere(this.readySql(''), this.readyParams())
        .execute();
      if (!claim.affected) return false;
    } else {
      await this.taskRepo.update({ id: In(ids) }, { lastReminderAt: new Date(), reminderUserId: userId });
    }

    const payload = this.payload(tasks);
    await this.notifications.sendTaskAlarm(userId, payload, { inbox });
    return true;
  }

  private async stopUser(userId: string): Promise<boolean> {
    const marked = await this.taskRepo.count({ where: { reminderUserId: userId } });
    if (!marked) return false;
    await this.notifications.stopTaskAlarm(userId);
    await this.taskRepo
      .createQueryBuilder()
      .update(Task)
      .set({ lastReminderAt: null, reminderUserId: null })
      .where('reminderUserId = :userId', { userId })
      .execute();
    return true;
  }

  /** Overdue longer than this no longer rings. */
  private oldest(): Date {
    return new Date(Date.now() - STOP_AFTER_DAYS * 86400000);
  }

  /** Tasks that should be ringing now: overdue, unfinished, not too old. */
  private dueQuery() {
    return this.taskRepo
      .createQueryBuilder('task')
      .innerJoin('task.assignee', 'assignee')
      .where('(assignee.isDeleted = false OR assignee.isDeleted IS NULL)')
      .andWhere("LOWER(COALESCE(assignee.status, 'active')) = 'active'")
      .andWhere('task.deadline IS NOT NULL')
      .andWhere('task.deadline <= :now', { now: new Date() })
      .andWhere('task.deadline >= :oldest', { oldest: this.oldest() })
      .andWhere('LOWER(task.status) NOT IN (:...done)', { done: FINISHED });
  }

  /** SQL: this task's back-off wait has passed. `alias` '' for a bare UPDATE. */
  private readySql(alias = 'task'): string {
    const col = (c: string) => (alias ? `${alias}.${c}` : `"${c}"`);
    return `(${col('lastReminderAt')} IS NULL OR ${col('lastReminderAt')} <= CASE
      WHEN ${col('deadline')} > :late1 THEN :wait1
      WHEN ${col('deadline')} > :late2 THEN :wait2
      ELSE :wait3 END)`;
  }

  private readyParams() {
    const now = Date.now();
    return {
      late1: new Date(now - BACKOFF[0].overdueUnderMs),
      wait1: new Date(now - BACKOFF[0].everyMs),
      late2: new Date(now - BACKOFF[1].overdueUnderMs),
      wait2: new Date(now - BACKOFF[1].everyMs),
      wait3: new Date(now - LATE_INTERVAL_MS),
    };
  }

  private async dueTasks(userId: string): Promise<Task[]> {
    // Quiet hours: nothing rings, and the phone's summary says the same.
    if (inQuietHours()) return [];
    return this.dueQuery()
      .andWhere('assignee.userId = :userId', { userId })
      .orderBy('task.deadline', 'ASC')
      .addOrderBy('task.createdAt', 'ASC')
      .getMany();
  }

  private payload(tasks: Task[]) {
    const shown = tasks.slice(0, 3).map((task) => this.short(task.title));
    const extra = tasks.length - shown.length;
    const title =
      tasks.length === 1
        ? `Task still open: ${this.short(tasks[0].title)}`
        : `${tasks.length} tasks still not finished`;
    const body =
      tasks.length === 1
        ? 'This keeps ringing until you mark it finished.'
        : `${shown.join(', ')}${extra > 0 ? ` and ${extra} more` : ''}. Mark them finished to stop the alarm.`;
    return {
      title: this.short(title, 120),
      body: this.short(body, 180),
      count: tasks.length,
      taskId: tasks[0].id,
      taskIds: tasks.slice(0, 30).map((task) => task.id),
    };
  }

  private short(value: string, max = 80): string {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  }

  private userIdOf(row: Record<string, unknown>): string | null {
    const id = row?.userId ?? row?.userid;
    return id ? String(id) : null;
  }
}
