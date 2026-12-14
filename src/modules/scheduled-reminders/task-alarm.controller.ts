import { Controller, Get, Req, UnauthorizedException } from '@nestjs/common';
import { timingSafeEqual } from 'crypto';
import { TaskAlarmService } from './task-alarm.service';

/**
 * Vercel (and any other host) has no long-lived process, so the in-process
 * cron never fires there. This URL is what the platform cron calls.
 * Set CRON_SECRET and send `Authorization: Bearer <CRON_SECRET>`.
 */
@Controller('internal/task-alarms')
export class TaskAlarmController {
  constructor(private readonly alarms: TaskAlarmService) {}

  @Get('tick')
  async tick(@Req() req: any) {
    if (!this.authorized(req)) {
      throw new UnauthorizedException('Invalid cron secret.');
    }
    return this.alarms.tick();
  }

  private authorized(req: any): boolean {
    const secret = process.env.CRON_SECRET || '';
    const header = String(req.headers?.authorization || '');
    const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    if (!secret) return process.env.NODE_ENV !== 'production';
    return this.same(token, secret);
  }

  private same(a: string, b: string): boolean {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    if (left.length !== right.length) return false;
    return timingSafeEqual(left, right);
  }
}
