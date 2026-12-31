import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, Between, In, IsNull, Not } from 'typeorm';
import { Employee } from '../employees/employee.entity';
import { Attendance } from '../attendance/attendance.entity';
import { Task } from '../projects/entities/task.entity';
import { normalizeTaskStatus } from '../projects/tasks.service';
import { Company } from '../companies/company.entity';
import { GRACE_DAYS, planOf } from '../../common/plans';
import { NotificationsService } from '../notifications/notifications.service';

/** All daily jobs run on India time, whatever the server's own zone is. */
const TZ = 'Asia/Kolkata';
const IST_OFFSET_MS = 330 * 60 * 1000;

/** IST calendar day "YYYY-MM-DD", `offset` days from today. */
export function istDay(offset = 0, from: Date = new Date()): string {
  return new Date(from.getTime() + IST_OFFSET_MS + offset * 86400000).toISOString().slice(0, 10);
}

/** First and last instant of an IST day. */
function istDayStart(day: string): Date {
  return new Date(`${day}T00:00:00+05:30`);
}
function istDayEnd(day: string): Date {
  return new Date(`${day}T23:59:59.999+05:30`);
}

/** Current IST hour (0-23). */
export function istHour(now: Date = new Date()): number {
  return new Date(now.getTime() + IST_OFFSET_MS).getUTCHours();
}

/** "YYYY-MM-DD" of a date column (string) or a Date, read on the IST calendar. */
function dayOf(value: any): string | null {
  if (!value) return null;
  if (typeof value === 'string') return value.slice(0, 10);
  const d = new Date(value);
  return isNaN(d.getTime()) ? null : istDay(0, d);
}

/** Hour (IST) after which the "you have not checked out" push goes out. */
const CHECKOUT_REMINDER_HOUR = 20;

/**
 * Daily HR reminders pushed to company admins:
 *  - birthdays occurring today
 *  - employees who complete another whole month of service today
 *
 * Runs once a day; each event becomes an admin notification (email + push) via
 * the existing NotificationsService, which already knows how to resolve the
 * admins of a company.
 */
@Injectable()
export class ScheduledRemindersService implements OnModuleInit {
  private readonly logger = new Logger(ScheduledRemindersService.name);

  onModuleInit() {
    // Without CRON_SECRET every platform cron call is refused in production,
    // so no daily reminder or task alarm would run on Vercel.
    if (process.env.NODE_ENV === 'production' && !process.env.CRON_SECRET) {
      this.logger.warn(
        'CRON_SECRET is not set: /internal/task-alarms/tick and /internal/daily-reminders/tick will refuse every call.',
      );
    }
  }

  constructor(
    @InjectRepository(Employee)
    private readonly employeeRepo: Repository<Employee>,
    @InjectRepository(Task)
    private readonly taskRepo: Repository<Task>,
    @InjectRepository(Company)
    private readonly companyRepo: Repository<Company>,
    @InjectRepository(Attendance)
    private readonly attendanceRepo: Repository<Attendance>,
    private readonly notifications: NotificationsService,
  ) {}

  private fullName(emp: Employee): string {
    const first = emp.user?.firstName || '';
    const last = emp.user?.lastName || '';
    return `${first} ${last}`.trim() || 'An employee';
  }

  /** Push greeting to the employee themself. */
  private async wishEmployee(emp: Employee, title: string, message: string, kind: string) {
    if (!emp.userId || !emp.companyId) return;
    await this.notifications
      .send({
        title,
        message,
        type: 'push',
        recipientFilter: 'employees',
        recipientIds: [emp.userId],
        companyId: emp.companyId,
        metadata: { type: kind, employeeId: emp.id },
      } as any)
      .catch((e) => this.logger.error(`${kind} failed for ${emp.id}: ${e?.message}`));
  }

  /**
   * Claims today's run of a daily job (IST date) so it runs once even when
   * the VPS @Cron and the Vercel cron URL both fire, or a cron retries.
   * Uses cron_run from src/migrations/2026-12-31-cron-runs.sql; before that
   * migration runs, every call is allowed (the old behaviour).
   */
  private async claimDay(job: string): Promise<boolean> {
    const day = istDay();
    try {
      const rows = await this.companyRepo.query(
        `INSERT INTO cron_run (job, day) VALUES ($1, $2)
         ON CONFLICT DO NOTHING RETURNING job`,
        [job, day],
      );
      const claimed = Array.isArray(rows) && rows.length > 0;
      if (!claimed) this.logger.log(`${job} already ran for ${day}; skipped.`);
      return claimed;
    } catch (err) {
      this.logger.warn(`cron_run guard unavailable (${err?.message}); running ${job} anyway.`);
      return true;
    }
  }

  /** All daily jobs, for the platform cron URL. */
  async runAllDaily(): Promise<{ hr: boolean; tasks: boolean; subscriptions: boolean; checkout: boolean }> {
    const hr = await this.runDailyReminders();
    const tasks = await this.runTaskReminders();
    const subscriptions = await this.runSubscriptionReminders();
    const checkout = await this.runCheckoutReminderIfDue();
    return { hr, tasks, subscriptions, checkout };
  }

  /**
   * Called from the every-minute platform tick: sends the evening
   * check-out reminder once the IST clock passes 20:00. claimDay keeps it to
   * once a day across hosts.
   */
  async runCheckoutReminderIfDue(): Promise<boolean> {
    if (istHour() < CHECKOUT_REMINDER_HOUR) return false;
    return this.runCheckoutReminders();
  }

  /**
   * 20:00 IST: push "you have not checked out" to everyone who checked in
   * today and is still open. One send per company.
   */
  @Cron('0 20 * * *', { name: 'daily-checkout-reminders', timeZone: TZ })
  async runCheckoutReminders(): Promise<boolean> {
    if (!(await this.claimDay('daily-checkout-reminders'))) return false;
    try {
      const rows = await this.attendanceRepo
        .createQueryBuilder('a')
        .innerJoin('a.employee', 'e')
        .select('e.userId', 'userId')
        .addSelect('e.companyId', 'companyId')
        .where('a.date = :day', { day: istDay() })
        .andWhere('a.checkInTime IS NOT NULL')
        .andWhere('a.checkOutTime IS NULL')
        .andWhere('(e.isDeleted = false OR e.isDeleted IS NULL)')
        .andWhere('e.userId IS NOT NULL')
        .andWhere('e.companyId IS NOT NULL')
        .getRawMany();

      const byCompany = new Map<string, Set<string>>();
      for (const r of rows) {
        const userId = r.userId ?? r.userid;
        const companyId = r.companyId ?? r.companyid;
        if (!userId || !companyId) continue;
        if (!byCompany.has(companyId)) byCompany.set(companyId, new Set());
        byCompany.get(companyId)!.add(String(userId));
      }

      let people = 0;
      for (const [companyId, ids] of byCompany) {
        const recipientIds = [...ids];
        if (!recipientIds.length) continue;
        people += recipientIds.length;
        await this.notifications
          .send({
            title: 'You have not checked out',
            message: 'You checked in today but have not checked out yet. Check out now, or ask HR to correct the time if you already left.',
            type: 'push',
            recipientFilter: 'custom',
            recipientIds,
            companyId,
            metadata: { type: 'ATTENDANCE', kind: 'checkout-reminder', date: istDay() },
          } as any)
          .catch((e) => this.logger.error(`Check-out reminder failed for company ${companyId}: ${e?.message}`));
      }
      this.logger.log(`Check-out reminders: ${people} people in ${byCompany.size} companies.`);
    } catch (err) {
      this.logger.error(`runCheckoutReminders failed: ${err?.message}`, err?.stack);
    }
    return true;
  }

  /** Whole months between two "YYYY-MM-DD" days. */
  private monthsCompleted(hire: string, today: string): number {
    const [hy, hm, hd] = hire.split('-').map(Number);
    const [ty, tm, td] = today.split('-').map(Number);
    let months = (ty - hy) * 12 + (tm - hm);
    if (td < hd) months -= 1;
    return months;
  }

  // Every day at 09:00 India time.
  @Cron('0 9 * * *', { name: 'daily-hr-reminders', timeZone: TZ })
  async runDailyReminders(): Promise<boolean> {
    if (!(await this.claimDay('daily-hr-reminders'))) return false;
    try {
      const employees = await this.employeeRepo.find({
        // Older rows say 'Active'.
        where: { isDeleted: false, status: In(['active', 'Active', 'ACTIVE']) },
        relations: ['user'],
      });

      const today = istDay();
      const todayMD = today.slice(5);

      for (const emp of employees) {
        if (!emp.companyId) continue;

        // --- Birthday today ---
        const dob = dayOf(emp.dateOfBirth);
        if (dob) {
          if (dob.slice(5) === todayMD) {
            await this.notifications
              .send({
                title: '🎂 Birthday today',
                message: `${this.fullName(emp)} has a birthday today. Wish them well!`,
                type: 'both',
                recipientFilter: 'admin',
                companyId: emp.companyId,
                metadata: { type: 'birthday', employeeId: emp.id },
              })
              .catch((e) => this.logger.error(`Birthday notify failed for ${emp.id}: ${e?.message}`));
            await this.wishEmployee(emp, '🎂 Happy birthday!', `Wishing you a wonderful year ahead, ${emp.user?.firstName || ''}!`.replace(', !', '!'), 'birthday-wish');
          }
        }

        // --- Monthly work-anniversary completed today ---
        const hire = dayOf(emp.hireDate);
        if (hire) {
          if (hire.slice(8) === today.slice(8)) {
            const months = this.monthsCompleted(hire, today);
            if (months >= 1) {
              const tenure =
                months % 12 === 0 ? `${months / 12} year(s)` : `${months} month(s)`;
              await this.notifications
                .send({
                  title: '📅 Work anniversary',
                  message: `${this.fullName(emp)} has completed ${tenure} of service today.`,
                  type: 'both',
                  recipientFilter: 'admin',
                  companyId: emp.companyId,
                  metadata: { type: 'work-anniversary', employeeId: emp.id, months },
                })
                .catch((e) => this.logger.error(`Anniversary notify failed for ${emp.id}: ${e?.message}`));
              // Whole years: thank the employee too
              if (months % 12 === 0) {
                await this.wishEmployee(emp, '🎉 Happy work anniversary!', `Thank you for ${months / 12} year(s) with us. Here's to many more!`, 'anniversary-wish');
              }
            }
          }
        }

        // --- Probation ends in 7 days: remind HR to confirm or extend ---
        if (emp.probationEndDate && emp.confirmationStatus !== 'confirmed') {
          if (dayOf(emp.probationEndDate) === istDay(7)) {
            await this.notifications
              .send({
                title: '📝 Probation ending soon',
                message: `${this.fullName(emp)}'s probation ends on ${String(emp.probationEndDate).slice(0, 10)}. Confirm or extend it from their profile.`,
                type: 'both',
                recipientFilter: 'admin',
                companyId: emp.companyId,
                metadata: { type: 'probation-ending', employeeId: emp.id },
              })
              .catch((e) => this.logger.error(`Probation notify failed for ${emp.id}: ${e?.message}`));
          }
        }
      }
      this.logger.log(`Daily HR reminders processed for ${employees.length} employees.`);
    } catch (err) {
      this.logger.error(`runDailyReminders failed: ${err?.message}`, err?.stack);
    }
    return true;
  }

  /**
   * Task deadlines: nudge each assignee once the day before a task is due, and
   * once on the first day it is overdue. Done tasks are skipped.
   */
  @Cron('0 9 * * *', { name: 'daily-task-reminders', timeZone: TZ })
  async runTaskReminders(): Promise<boolean> {
    if (!(await this.claimDay('daily-task-reminders'))) return false;
    try {
      // IST days, not the server's.
      const startOf = (offset: number) => istDayStart(istDay(offset));
      const endOf = (offset: number) => istDayEnd(istDay(offset));

      const [dueTomorrow, overdueSinceToday] = await Promise.all([
        this.taskRepo.find({
          where: { deadline: Between(startOf(1), endOf(1)), assigneeId: Not(IsNull()) },
          relations: ['assignee'],
        }),
        this.taskRepo.find({
          where: { deadline: Between(startOf(-1), endOf(-1)), assigneeId: Not(IsNull()) },
          relations: ['assignee'],
        }),
      ]);

      const send = async (task: Task, title: string, message: string, kind: string) => {
        const userId = task.assignee?.userId;
        if (!userId || !task.companyId || normalizeTaskStatus(task.status) === 'done') return;
        await this.notifications
          .send({
            title,
            message,
            type: 'both',
            recipientFilter: 'custom',
            recipientIds: [userId],
            companyId: task.companyId,
            metadata: { type: 'TASK_ASSIGNED', kind, taskId: task.id },
          } as any)
          .catch((e) => this.logger.error(`${kind} failed for task ${task.id}: ${e?.message}`));
      };

      for (const t of dueTomorrow) {
        await send(t, '⏰ Task due tomorrow', `"${t.title}" is due tomorrow.`, 'task-due-soon');
      }
      for (const t of overdueSinceToday) {
        await send(t, '⚠️ Task overdue', `"${t.title}" was due yesterday and is not done yet.`, 'task-overdue');
      }
      this.logger.log(
        `Task reminders: ${dueTomorrow.length} due tomorrow, ${overdueSinceToday.length} newly overdue.`,
      );
    } catch (err) {
      this.logger.error(`runTaskReminders failed: ${err?.message}`, err?.stack);
    }
    return true;
  }

  /**
   * Subscription reminders to each company's admins: 7, 3 and 1 days before the
   * package or trial ends, the day it ends (grace starts), and the day the
   * workspace turns read-only.
   */
  @Cron('0 10 * * *', { name: 'daily-subscription-reminders', timeZone: TZ })
  async runSubscriptionReminders(): Promise<boolean> {
    if (!(await this.claimDay('daily-subscription-reminders'))) return false;
    try {
      const companies = await this.companyRepo.find({ where: { isDeleted: false, status: 'active' } });
      const DAY = 86400000;
      const today = istDayStart(istDay());
      let sent = 0;
      for (const c of companies) {
        const plan = planOf(c.plan);
        const raw = plan.id === 'trial' ? c.trialEndsAt : c.subscriptionEndsAt;
        if (!raw) continue;
        const end = new Date(raw);
        const endDay = istDayStart(istDay(0, end));
        const days = Math.round((endDay.getTime() - today.getTime()) / DAY);
        const what = plan.id === 'trial' ? 'free trial' : `${plan.name} package`;
        let title = '';
        let message = '';
        if ([7, 3, 1].includes(days)) {
          title = `Your ${what} ends in ${days} day${days === 1 ? '' : 's'}`;
          message = `${c.name}'s ${what} ends on ${end.toDateString()}. Renew from the Subscription page to keep everything running.`;
        } else if (days === 0) {
          title = `Your ${what} ends today`;
          message = `${c.name}'s ${what} ends today. You have ${GRACE_DAYS} more days before the workspace becomes read-only.`;
        } else if (days === -GRACE_DAYS) {
          title = 'Workspace is now read-only';
          message = `${c.name}'s ${what} ended ${GRACE_DAYS} days ago, so the workspace is now read-only. Activate a package on the Subscription page to continue.`;
        } else {
          continue;
        }
        await this.notifications
          .send({
            title,
            message,
            type: 'both',
            recipientFilter: 'admin',
            companyId: c.id,
            metadata: { type: 'SUBSCRIPTION', plan: plan.id, days },
          } as any)
          .then(() => sent++)
          .catch((e) => this.logger.error(`Subscription reminder failed for ${c.id}: ${e?.message}`));
      }
      this.logger.log(`Subscription reminders sent: ${sent}.`);
    } catch (err) {
      this.logger.error(`runSubscriptionReminders failed: ${err?.message}`, err?.stack);
    }
    return true;
  }
}
