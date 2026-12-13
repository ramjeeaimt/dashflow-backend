import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, Between, IsNull, Not } from 'typeorm';
import { Employee } from '../employees/employee.entity';
import { Task } from '../projects/entities/task.entity';
import { normalizeTaskStatus } from '../projects/tasks.service';
import { Company } from '../companies/company.entity';
import { GRACE_DAYS, planOf } from '../../common/plans';
import { NotificationsService } from '../notifications/notifications.service';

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
export class ScheduledRemindersService {
  private readonly logger = new Logger(ScheduledRemindersService.name);

  constructor(
    @InjectRepository(Employee)
    private readonly employeeRepo: Repository<Employee>,
    @InjectRepository(Task)
    private readonly taskRepo: Repository<Task>,
    @InjectRepository(Company)
    private readonly companyRepo: Repository<Company>,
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

  private monthsCompleted(hire: Date, today: Date): number {
    let months =
      (today.getFullYear() - hire.getFullYear()) * 12 +
      (today.getMonth() - hire.getMonth());
    if (today.getDate() < hire.getDate()) months -= 1;
    return months;
  }

  // Every day at 09:00 (server time).
  @Cron(CronExpression.EVERY_DAY_AT_9AM, { name: 'daily-hr-reminders' })
  async runDailyReminders(): Promise<void> {
    try {
      const employees = await this.employeeRepo.find({
        where: { isDeleted: false, status: 'active' },
        relations: ['user'],
      });

      const today = new Date();
      const tMonth = today.getMonth();
      const tDate = today.getDate();

      for (const emp of employees) {
        if (!emp.companyId) continue;

        // --- Birthday today ---
        if (emp.dateOfBirth) {
          const dob = new Date(emp.dateOfBirth);
          if (dob.getMonth() === tMonth && dob.getDate() === tDate) {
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
        if (emp.hireDate) {
          const hire = new Date(emp.hireDate);
          if (hire.getDate() === tDate) {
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
          const end = new Date(`${String(emp.probationEndDate).slice(0, 10)}T00:00:00`);
          const days = Math.round((end.getTime() - new Date(today.getFullYear(), tMonth, tDate).getTime()) / 86400000);
          if (days === 7) {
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
  }

  /**
   * Task deadlines: nudge each assignee once the day before a task is due, and
   * once on the first day it is overdue. Done tasks are skipped.
   */
  @Cron(CronExpression.EVERY_DAY_AT_9AM, { name: 'daily-task-reminders' })
  async runTaskReminders(): Promise<void> {
    try {
      const startOf = (offset: number) => {
        const d = new Date();
        d.setHours(0, 0, 0, 0);
        d.setDate(d.getDate() + offset);
        return d;
      };
      const endOf = (offset: number) => new Date(startOf(offset + 1).getTime() - 1);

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
  }

  /**
   * Subscription reminders to each company's admins: 7, 3 and 1 days before the
   * package or trial ends, the day it ends (grace starts), and the day the
   * workspace turns read-only.
   */
  @Cron(CronExpression.EVERY_DAY_AT_10AM, { name: 'daily-subscription-reminders' })
  async runSubscriptionReminders(): Promise<void> {
    try {
      const companies = await this.companyRepo.find({ where: { isDeleted: false, status: 'active' } });
      const DAY = 86400000;
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      let sent = 0;
      for (const c of companies) {
        const plan = planOf(c.plan);
        const raw = plan.id === 'trial' ? c.trialEndsAt : c.subscriptionEndsAt;
        if (!raw) continue;
        const end = new Date(raw);
        const endDay = new Date(end);
        endDay.setHours(0, 0, 0, 0);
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
  }
}
