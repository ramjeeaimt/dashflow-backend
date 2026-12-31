import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, LessThanOrEqual, Repository } from 'typeorm';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { AssistantReminder, AssistantUsage } from './assistant.entities';
import { planOf } from '../../common/plans';
import { Company } from '../companies/company.entity';
import { NotificationsService } from '../notifications/notifications.service';

type Bubble = {
  id: string;
  role: 'assistant';
  kind: 'text' | 'reminder' | 'done' | 'limit';
  text?: string;
  title?: string;
  detail?: string;
  when?: string;
  href?: string;
};

const PLACES = [
  { test: /attendance|check-?in|check-?out/i, title: 'Attendance', detail: 'Open the attendance register.', href: '/attendance-management' },
  { test: /\bleave\b/i, title: 'Leave', detail: 'Review or request leave.', href: '/employee/leaves' },
  { test: /payroll|payslip|salary/i, title: 'Payroll', detail: 'Open payroll.', href: '/employee/payroll' },
  { test: /\bdocuments?\b|\bpolicy\b/i, title: 'Documents', detail: 'Open the document desk.', href: '/documents' },
  { test: /employee|people|directory/i, title: 'People', detail: 'Open the directory.', href: '/employee-management' },
  { test: /task|project/i, title: 'Tasks', detail: 'Open the task board.', href: '/task-management' },
];

@Injectable()
export class AssistantService {
  private readonly logger = new Logger(AssistantService.name);

  constructor(
    @InjectRepository(AssistantUsage) private readonly usageRepo: Repository<AssistantUsage>,
    @InjectRepository(AssistantReminder) private readonly reminderRepo: Repository<AssistantReminder>,
    @InjectRepository(Company) private readonly companyRepo: Repository<Company>,
    private readonly notifications: NotificationsService,
    private readonly config: ConfigService,
  ) {}

  async usageFor(user: any) {
    const company = await this.companyOf(user);
    const plan = planOf(company?.plan);
    const row = await this.row(user.id, company?.id);
    return this.meter(row.tokensUsed, plan);
  }

  async chat(user: any, message: string, files: Express.Multer.File[] = []) {
    const company = await this.companyOf(user);
    const plan = planOf(company?.plan);
    const row = await this.row(user.id, company?.id);
    const images = files.filter((f) => f.mimetype.startsWith('image/'));
    const pdfs = files.filter((f) => f.mimetype === 'application/pdf' || /\.pdf$/i.test(f.originalname));
    const promptTokens = this.tokens(message) + images.length * 800 + pdfs.length * 1200;

    // Reserve the prompt's tokens in one UPDATE: two chats at once can no
    // longer both pass the check and go over the allowance.
    const reserved = await this.usageRepo
      .createQueryBuilder()
      .update(AssistantUsage)
      .set({ tokensUsed: () => `"tokensUsed" + ${Number(promptTokens)}` })
      .where('id = :id', { id: row.id })
      .andWhere(`"tokensUsed" + :spend <= :limit`, { spend: promptTokens, limit: plan.aiMonthlyTokens })
      .execute();
    if (!reserved.affected) {
      const fresh = await this.usageRepo.findOne({ where: { id: row.id } });
      if (fresh) row.tokensUsed = fresh.tokensUsed;
      throw new HttpException(
        {
          message: `This month's ${plan.name} allowance is used up (${plan.aiMonthlyTokens.toLocaleString()} tokens). It resets next month.`,
          usage: this.meter(row.tokensUsed, plan),
        },
        HttpStatus.PAYMENT_REQUIRED,
      );
    }

    const bubbles: Bubble[] = [];
    const reminder = this.readReminder(message);
    if (reminder) {
      const saved = await this.reminderRepo.save(
        this.reminderRepo.create({
          userId: user.id,
          companyId: company?.id,
          title: reminder.title,
          note: reminder.note,
          remindAt: reminder.when,
        }),
      );
      // The chat bubble below is the confirmation. The push itself goes out
      // at remindAt, from sendDueReminders() (minute cron or the tick URL).
      bubbles.push({
        id: saved.id,
        role: 'assistant',
        kind: 'reminder',
        title: reminder.title,
        detail: reminder.note,
        when: reminder.when.toISOString(),
      });
    }

    for (const place of PLACES) {
      if (place.test.test(message)) {
        bubbles.push({
          id: `done-${place.href}`,
          role: 'assistant',
          kind: 'done',
          title: place.title,
          detail: place.detail,
          href: place.href,
        });
      }
    }

    const text = await this.reply(message, files, Boolean(reminder));
    bubbles.unshift({
      id: `text-${Date.now()}`,
      role: 'assistant',
      kind: 'text',
      text,
    });

    const replyTokens = this.tokens(text);
    const spent = promptTokens + replyTokens;
    await this.usageRepo.increment({ id: row.id }, 'tokensUsed', replyTokens);
    const after = await this.usageRepo.findOne({ where: { id: row.id } });
    row.tokensUsed = after?.tokensUsed ?? row.tokensUsed + spent;

    return { usage: this.meter(row.tokensUsed, plan), spent, bubbles };
  }

  @Cron(CronExpression.EVERY_MINUTE, { name: 'assistant-reminders' })
  async runScheduled(): Promise<void> {
    await this.sendDueReminders();
  }

  /**
   * Sends every reminder whose time has come, once. Each row is claimed
   * (sentAt set) before its push, so two hosts ticking at once cannot both
   * send it. Safe to call from the scheduler and the cron URL.
   */
  async sendDueReminders(): Promise<{ sent: number }> {
    let sent = 0;
    try {
      const due = await this.reminderRepo.find({
        where: { sentAt: IsNull(), remindAt: LessThanOrEqual(new Date()) },
        order: { remindAt: 'ASC' },
        take: 100,
      });
      if (!due.length) return { sent };
      const claim = await this.reminderRepo
        .createQueryBuilder()
        .update(AssistantReminder)
        .set({ sentAt: new Date() })
        .where({ id: In(due.map((r) => r.id)), sentAt: IsNull() })
        .returning(['id'])
        .execute();
      const claimed = new Set<string>(
        (Array.isArray(claim.raw) ? claim.raw : []).map((row: any) => String(row?.id)),
      );
      for (const reminder of due) {
        if (!claimed.has(reminder.id) || !reminder.companyId) continue;
        await this.notifications
          .send({
            title: reminder.title || 'Reminder',
            message: reminder.note || 'Reminder',
            type: 'push',
            recipientFilter: 'custom',
            recipientIds: [reminder.userId],
            companyId: reminder.companyId,
            metadata: { type: 'assistant-reminder', reminderId: reminder.id },
          })
          .then(() => sent++)
          .catch((e) => this.logger.warn(`Reminder push failed for ${reminder.id}: ${e?.message}`));
      }
      if (sent) this.logger.log(`Assistant reminders sent: ${sent}.`);
    } catch (err) {
      this.logger.error(`Assistant reminder tick failed: ${err?.message}`);
    }
    return { sent };
  }

  private async reply(message: string, files: Express.Multer.File[], savedReminder: boolean) {
    const key = this.config.get<string>('GEMINI_API_KEY');
    if (key) {
      try {
        return await this.gemini(key, message, files, savedReminder);
      } catch (e) {
        this.logger.warn(`Gemini reply failed, using the built-in assistant: ${e?.message}`);
      }
    }
    return this.localReply(message, files, savedReminder);
  }

  private localReply(message: string, files: Express.Multer.File[], savedReminder: boolean) {
    const names = files.map((f) => f.originalname).filter(Boolean);
    const bits: string[] = [];
    if (savedReminder) bits.push('The reminder is saved and will show in your notifications.');
    if (names.length) bits.push(`I have the file${names.length > 1 ? 's' : ''} ${names.join(', ')} in this chat.`);
    if (!bits.length) {
      bits.push('Tell me what you want done. I can set a reminder, open attendance, leave, payroll, documents, people, or tasks, and I can look at an image or a PDF you attach.');
    }
    if (message && !savedReminder && names.length === 0 && !PLACES.some((p) => p.test.test(message))) {
      return `I can help with that inside Dashflow. ${bits[0]}`;
    }
    return bits.join(' ');
  }

  private async gemini(key: string, message: string, files: Express.Multer.File[], savedReminder: boolean) {
    const parts: any[] = [
      {
        text: [
          'You are Dashflow, the assistant inside a company workspace for people, attendance, leave, payroll, and documents.',
          'Answer in plain sentences. Do not invent records you were not given.',
          savedReminder ? 'A reminder was just saved. Mention that briefly.' : '',
          `The person said: ${message || '(no text, only a file)'}`,
        ].filter(Boolean).join('\n'),
      },
    ];
    for (const file of files) {
      if (file.size > 1_500_000) continue;
      if (!file.mimetype.startsWith('image/') && file.mimetype !== 'application/pdf') continue;
      parts.push({ inline_data: { mime_type: file.mimetype, data: file.buffer.toString('base64') } });
    }
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: { maxOutputTokens: 500 },
        }),
      },
    );
    if (!res.ok) throw new Error(`Gemini ${res.status}`);
    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join('\n').trim();
    if (!text) throw new Error('Empty Gemini reply');
    return text;
  }

  private readReminder(message: string) {
    if (!/\bremind\b|\breminder\b/i.test(message)) return null;
    const note = message.replace(/^\s*(please\s+)?remind(?:er)?\s+(me\s+)?(to\s+)?/i, '').trim() || 'Reminder';
    return { title: 'Reminder', note, when: this.when(message) };
  }

  private when(message: string) {
    const now = new Date();
    const inHours = message.match(/\bin\s+(\d+)\s+hour/i);
    if (inHours) return new Date(now.getTime() + Number(inHours[1]) * 3600000);
    const at = new Date(now);
    if (/\btomorrow\b/i.test(message)) at.setDate(at.getDate() + 1);
    at.setHours(9, 0, 0, 0);
    if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
    return at;
  }

  private tokens(text: string) {
    return Math.max(1, Math.ceil(String(text || '').length / 4));
  }

  private meter(used: number, plan: ReturnType<typeof planOf>) {
    const limit = plan.aiMonthlyTokens;
    return {
      used,
      limit,
      remaining: Math.max(0, limit - used),
      plan: plan.name,
    };
  }

  private async companyOf(user: any) {
    const id = user?.company?.id || user?.companyId;
    if (!id) return null;
    return this.companyRepo.findOne({ where: { id } });
  }

  private async row(userId: string, companyId?: string) {
    const period = new Date().toISOString().slice(0, 7);
    let row = await this.usageRepo.findOne({ where: { userId, period } });
    if (!row) {
      // Two first chats of the month at once: the second insert is ignored
      // (unique userId + period) instead of failing.
      await this.usageRepo
        .createQueryBuilder()
        .insert()
        .into(AssistantUsage)
        .values({ userId, companyId, period, tokensUsed: 0 })
        .orIgnore()
        .execute();
      row = await this.usageRepo.findOne({ where: { userId, period } });
      if (!row) throw new HttpException('Could not start this month\'s allowance. Try again.', HttpStatus.SERVICE_UNAVAILABLE);
    }
    return row;
  }
}
