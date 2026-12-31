import { Controller, Get, Req } from '@nestjs/common';
import { TaskAlarmService } from './task-alarm.service';
import { AssistantService } from '../assistant/assistant.service';
import { assertCronRequest } from './cron-auth';
import { ScheduledRemindersService } from './scheduled-reminders.service';

/**
 * Vercel (and any other host) has no long-lived process, so the in-process
 * cron never fires there. This URL is what the platform cron calls every
 * minute: task alarms, plus assistant reminders that are now due.
 * Set CRON_SECRET and send `Authorization: Bearer <CRON_SECRET>`.
 */
@Controller('internal/task-alarms')
export class TaskAlarmController {
  constructor(
    private readonly alarms: TaskAlarmService,
    private readonly assistant: AssistantService,
    private readonly reminders: ScheduledRemindersService,
  ) {}

  @Get('tick')
  async tick(@Req() req: any) {
    assertCronRequest(req);
    const alarms = await this.alarms.tick();
    const reminders = await this.assistant.sendDueReminders();
    // Evening "you have not checked out" push: once a day after 20:00 IST.
    const checkout = await this.reminders.runCheckoutReminderIfDue().catch(() => false);
    return { ...alarms, reminders, checkout };
  }
}
