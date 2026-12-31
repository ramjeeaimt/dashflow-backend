import { Controller, Get, Req } from '@nestjs/common';
import { ScheduledRemindersService } from './scheduled-reminders.service';
import { assertCronRequest } from './cron-auth';

/**
 * Daily HR, task-deadline and subscription reminders for hosts without a
 * long-lived process (Vercel cron calls this once a day). Each job runs at
 * most once per IST day, so the VPS @Cron and this URL never double-send.
 * Same CRON_SECRET bearer check as the task-alarm tick.
 */
@Controller('internal/daily-reminders')
export class DailyRemindersController {
  constructor(private readonly reminders: ScheduledRemindersService) {}

  @Get('tick')
  async tick(@Req() req: any) {
    assertCronRequest(req);
    return this.reminders.runAllDaily();
  }
}
