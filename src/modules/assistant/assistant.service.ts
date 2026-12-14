import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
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

    if (row.tokensUsed + promptTokens > plan.aiMonthlyTokens) {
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
      if (company?.id) {
        await this.notifications
          .send({
            title: reminder.title,
            message: reminder.note,
            type: 'push',
            recipientFilter: 'employees',
            recipientIds: [user.id],
            companyId: company.id,
            metadata: { type: 'assistant-reminder', reminderId: saved.id },
          } as any)
          .catch((e) => this.logger.warn(`Reminder push failed: ${e?.message}`));
      }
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

    const spent = promptTokens + this.tokens(text);
    row.tokensUsed += spent;
    await this.usageRepo.save(row);

    return { usage: this.meter(row.tokensUsed, plan), spent, bubbles };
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
      row = this.usageRepo.create({ userId, companyId, period, tokensUsed: 0 });
      row = await this.usageRepo.save(row);
    }
    return row;
  }
}
