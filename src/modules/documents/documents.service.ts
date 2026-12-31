import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { MailerService } from '@nestjs-modules/mailer';
import { In, IsNull, MoreThanOrEqual, Not, Repository } from 'typeorm';
import { randomBytes } from 'crypto';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { Express } from 'express';
import { Employee } from '../employees/employee.entity';
import { User } from '../users/user.entity';
import { Client } from '../clients/client.entity';
import { Company } from '../companies/company.entity';
import { EmployeeExit } from '../offboarding/employee-exit.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { isOriginAllowed } from '../../setup';
import { isPlatformAdmin } from '../../common/platform';
import {
  CompanyDocument,
  DocumentAcknowledgement,
  DocumentBrand,
  DocumentDelivery,
} from './document.entities';
import {
  CreateDocumentBrandDto,
  CreateDocumentDto,
  PublishDocumentDto,
  SendDocumentDto,
  UpdateDocumentBrandDto,
  UpdateDocumentDto,
} from './dto/documents.dto';

const MAX_DESIGN_BYTES = 3 * 1024 * 1024;
const MAX_PAGES = 30;
const EXITED_STATUSES = ['inactive', 'terminated'];

const fullName = (u?: Partial<User> | null) =>
  [u?.firstName, u?.lastName].filter(Boolean).join(' ').trim() || u?.email || '';

const escapeHtml = (s: string) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const safeFileName = (s: string) =>
  (String(s || 'document').replace(/[^a-z0-9 _-]+/gi, '').trim().replace(/\s+/g, '_') || 'document').slice(0, 80);

// Fields left out of list responses so they stay small
const LIST_DELIVERY_FIELDS: (keyof DocumentDelivery)[] = [
  'id', 'documentId', 'title', 'category', 'recipientType', 'employeeId', 'userId', 'clientId',
  'recipientName', 'recipientEmail', 'subject', 'requireAcknowledgement', 'emailed', 'emailError',
  'sentByName', 'sentAt', 'viewedAt', 'acknowledgedAt', 'revokedAt', 'accessToken',
];

@Injectable()
export class DocumentsService {
  private readonly logger = new Logger(DocumentsService.name);

  constructor(
    @InjectRepository(CompanyDocument)
    private readonly docRepo: Repository<CompanyDocument>,
    @InjectRepository(DocumentDelivery)
    private readonly deliveryRepo: Repository<DocumentDelivery>,
    @InjectRepository(DocumentAcknowledgement)
    private readonly ackRepo: Repository<DocumentAcknowledgement>,
    @InjectRepository(DocumentBrand)
    private readonly brandRepo: Repository<DocumentBrand>,
    @InjectRepository(Employee)
    private readonly employeeRepo: Repository<Employee>,
    @InjectRepository(Client)
    private readonly clientRepo: Repository<Client>,
    @InjectRepository(Company)
    private readonly companyRepo: Repository<Company>,
    @InjectRepository(EmployeeExit)
    private readonly exitRepo: Repository<EmployeeExit>,
    private readonly mailer: MailerService,
    private readonly notifications: NotificationsService,
  ) {}

  // ── helpers ────────────────────────────────────────────────────────────

  private isSuperAdmin(user: any) {
    return isPlatformAdmin(user);
  }

  private companyOf(user: any): string | undefined {
    return user?.company?.id || user?.companyId;
  }

  private requireCompany(user: any): string {
    const companyId = this.companyOf(user);
    if (!companyId) throw new BadRequestException('Select a company first');
    return companyId;
  }

  private assertSameCompany(user: any, companyId?: string | null) {
    if (this.isSuperAdmin(user) && !this.companyOf(user)) return;
    if (!companyId || companyId !== this.companyOf(user)) {
      throw new ForbiddenException('This document belongs to another company');
    }
  }

  private validateDesign(design: any) {
    if (!design || typeof design !== 'object' || !Array.isArray(design.pages)) {
      throw new BadRequestException('Design must contain a list of pages');
    }
    if (design.pages.length === 0) throw new BadRequestException('A document needs at least one page');
    if (design.pages.length > MAX_PAGES) throw new BadRequestException(`A document can have at most ${MAX_PAGES} pages`);
    if (Buffer.byteLength(JSON.stringify(design)) > MAX_DESIGN_BYTES) {
      throw new BadRequestException('This design is too large. Upload images instead of pasting them.');
    }
  }

  private async loadDocument(user: any, id: string) {
    const doc = await this.docRepo.findOne({ where: { id } });
    if (!doc) throw new NotFoundException('Document not found');
    this.assertSameCompany(user, doc.companyId);
    return doc;
  }

  private async ownEmployee(user: any) {
    const companyId = this.companyOf(user);
    return this.employeeRepo.findOne({
      where: companyId
        ? { userId: user.id, companyId, isDeleted: false }
        : { userId: user.id, isDeleted: false },
    });
  }

  private appUrl(origin?: string) {
    const fromEnv = (process.env.FRONTEND_URL || '').replace(/\/+$/, '');
    if (fromEnv) return fromEnv;
    if (origin && /^https?:\/\//.test(origin) && isOriginAllowed(origin)) return origin.replace(/\/+$/, '');
    return 'http://localhost:5173';
  }

  private newToken() {
    return randomBytes(24).toString('hex');
  }

  /** The company details documents can show (merge fields, logo, signature). */
  private companyInfo(company?: Company | null) {
    if (!company) return null;
    return {
      name: company.name,
      logo: company.logo || null,
      email: company.email || null,
      phone: company.phone || null,
      website: company.website || null,
      address: [company.address, company.city, company.postalCode, company.country].filter(Boolean).join(', '),
      signature: company.payslipSignature || null,
    };
  }

  /** Push the active brand onto Company so every document bind stays in sync. */
  private async syncCompanyBrand(companyId: string, brand: DocumentBrand) {
    await this.companyRepo.update(companyId, {
      logo: brand.logo || null,
      payslipSignature: brand.signature || null,
    } as any);
  }

  private async loadBrand(user: any, id: string) {
    const brand = await this.brandRepo.findOne({ where: { id } });
    if (!brand) throw new NotFoundException('Branding pack not found');
    this.assertSameCompany(user, brand.companyId);
    return brand;
  }

  // ── Library (admin / HR) ───────────────────────────────────────────────

  async list(user: any, query: { category?: string; search?: string; templates?: string }) {
    const companyId = this.requireCompany(user);
    const qb = this.docRepo
      .createQueryBuilder('d')
      .where('d.companyId = :companyId', { companyId })
      .orderBy('d.updatedAt', 'DESC');
    if (query?.category) qb.andWhere('d.category IN (:...cats)', { cats: String(query.category).split(',') });
    if (query?.templates === 'true') qb.andWhere('d.isTemplate = true');
    if (query?.search) qb.andWhere('LOWER(d.title) LIKE :q', { q: `%${String(query.search).toLowerCase()}%` });
    const docs = await qb.getMany();
    if (!docs.length) return [];

    const counts = await this.deliveryRepo
      .createQueryBuilder('x')
      .select('x.documentId', 'documentId')
      .addSelect('COUNT(*)', 'sent')
      .where('x.documentId IN (:...ids)', { ids: docs.map((d) => d.id) })
      .andWhere('x.revokedAt IS NULL')
      .groupBy('x.documentId')
      .getRawMany();
    const sentBy = new Map(counts.map((c) => [c.documentId, Number(c.sent) || 0]));
    return docs.map((d) => ({ ...d, sentCount: sentBy.get(d.id) || 0 }));
  }

  async findOne(user: any, id: string) {
    return this.loadDocument(user, id);
  }

  async create(user: any, dto: CreateDocumentDto) {
    const companyId = this.requireCompany(user);
    this.validateDesign(dto.design);
    const doc = this.docRepo.create({
      companyId,
      title: dto.title.trim(),
      category: dto.category || 'other',
      description: dto.description?.trim() || null,
      design: dto.design,
      isTemplate: !!dto.isTemplate,
      createdById: user.id,
      createdByName: fullName(user),
      updatedByName: fullName(user),
    });
    return this.docRepo.save(doc);
  }

  async update(user: any, id: string, dto: UpdateDocumentDto) {
    const doc = await this.loadDocument(user, id);
    if (dto.design !== undefined) {
      this.validateDesign(dto.design);
      doc.design = dto.design;
    }
    if (dto.title !== undefined) doc.title = dto.title.trim();
    if (dto.category !== undefined) doc.category = dto.category;
    if (dto.description !== undefined) doc.description = dto.description?.trim() || null;
    if (dto.isTemplate !== undefined) doc.isTemplate = dto.isTemplate;
    doc.updatedByName = fullName(user);
    return this.docRepo.save(doc);
  }

  async duplicate(user: any, id: string) {
    const src = await this.loadDocument(user, id);
    const copy = this.docRepo.create({
      companyId: src.companyId,
      title: `${src.title} (copy)`.slice(0, 200),
      category: src.category,
      description: src.description,
      design: src.design,
      isTemplate: false,
      createdById: user.id,
      createdByName: fullName(user),
      updatedByName: fullName(user),
    });
    return this.docRepo.save(copy);
  }

  async remove(user: any, id: string) {
    const doc = await this.loadDocument(user, id);
    // Copies already sent keep working: they hold their own snapshot.
    await this.deliveryRepo.update({ documentId: doc.id }, { documentId: null });
    await this.ackRepo.delete({ documentId: doc.id });
    await this.docRepo.delete(doc.id);
    return { deleted: true };
  }

  async publish(user: any, id: string, dto: PublishDocumentDto) {
    const doc = await this.loadDocument(user, id);
    const wasPublished = doc.isPublished;
    doc.isPublished = dto.published;
    doc.publishedAt = dto.published ? doc.publishedAt || new Date() : null;
    if (dto.requireAcknowledgement !== undefined) doc.requireAcknowledgement = dto.requireAcknowledgement;
    doc.updatedByName = fullName(user);
    const saved = await this.docRepo.save(doc);

    if (dto.published && !wasPublished) {
      const recipientIds = await this.activeEmployeeUserIds(doc.companyId);
      await this.notifyUsers(
        doc.companyId,
        recipientIds,
        `New company policy: ${doc.title}`,
        doc.requireAcknowledgement
          ? 'Please read it and confirm in My documents.'
          : 'You can read it any time in My documents.',
        { type: 'document', documentId: doc.id, link: `/employee/documents?policy=${doc.id}` },
      );
    }
    return saved;
  }

  /** Every current employee, and whether they have confirmed a published document. */
  async acknowledgements(user: any, id: string) {
    const doc = await this.loadDocument(user, id);
    const [employees, acks] = await Promise.all([
      this.employeeRepo.find({
        where: { companyId: doc.companyId, isDeleted: false, status: Not(In(EXITED_STATUSES)) },
        relations: ['user', 'designation', 'department'],
      }),
      this.ackRepo.find({ where: { documentId: doc.id } }),
    ]);
    const ackByUser = new Map(acks.map((a) => [a.userId, a.acknowledgedAt]));
    const rows = employees
      .filter((e) => e.userId)
      .map((e) => ({
        employeeId: e.id,
        name: fullName(e.user),
        email: e.user?.email || null,
        designation: e.designation?.name || null,
        department: e.department?.name || null,
        acknowledgedAt: ackByUser.get(e.userId) || null,
      }))
      .sort((a, b) => Number(!!a.acknowledgedAt) - Number(!!b.acknowledgedAt) || a.name.localeCompare(b.name));
    return {
      total: rows.length,
      acknowledged: rows.filter((r) => r.acknowledgedAt).length,
      employees: rows,
    };
  }

  // ── Recipients & merge data ────────────────────────────────────────────

  /**
   * People a document can be sent to, with the values the editor uses to fill
   * merge fields. Includes employees who have left, for experience and
   * relieving letters.
   */
  async recipients(user: any) {
    const companyId = this.requireCompany(user);
    const [company, employees, exits, clients] = await Promise.all([
      this.companyRepo.findOne({ where: { id: companyId } }),
      this.employeeRepo.find({
        where: { companyId, isDeleted: false },
        relations: ['user', 'designation', 'department'],
      }),
      this.exitRepo.find({
        where: { companyId, status: In(['notice_period', 'completed']) },
        order: { createdAt: 'DESC' },
      }),
      // Only this company's clients. Old clients with no company are not
      // offered (they showed in every company); give them a company first.
      this.clientRepo.find({
        where: { companyId },
        order: { name: 'ASC' },
      }),
    ]);

    const lastDayByEmployee = new Map<string, string>();
    for (const x of exits) {
      if (!lastDayByEmployee.has(x.employeeId) && x.lastWorkingDay) {
        lastDayByEmployee.set(x.employeeId, String(x.lastWorkingDay).slice(0, 10));
      }
    }

    return {
      company: this.companyInfo(company),
      employees: employees
        .map((e) => ({
          id: e.id,
          userId: e.userId || null,
          name: fullName(e.user),
          firstName: e.user?.firstName || '',
          lastName: e.user?.lastName || '',
          email: e.user?.email || null,
          employeeCode: e.employeeCode || null,
          designation: e.designation?.name || null,
          department: e.department?.name || null,
          joiningDate: e.hireDate ? new Date(e.hireDate).toISOString().slice(0, 10) : null,
          lastWorkingDay: lastDayByEmployee.get(e.id) || null,
          status: e.status || 'active',
          avatar: e.avatar || null,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      clients: clients.map((c) => ({
        id: c.id,
        name: c.name,
        email: c.email || null,
        company: c.company || null,
        phone: c.phone || null,
        address: [c.address1, c.city, c.state, c.pincode, c.country].filter(Boolean).join(', '),
      })),
    };
  }

  // ── Sending ────────────────────────────────────────────────────────────

  /** Accepts JSON, or multipart with a `payload` JSON field plus one PDF per recipient. */
  async parseSendPayload(body: any): Promise<SendDocumentDto> {
    let raw = body;
    if (body && typeof body.payload === 'string') {
      try {
        raw = JSON.parse(body.payload);
      } catch {
        throw new BadRequestException('payload must be valid JSON');
      }
    }
    const dto = plainToInstance(SendDocumentDto, raw || {});
    const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: false });
    if (errors.length) {
      const messages: string[] = [];
      const walk = (errs: any[]) =>
        errs.forEach((e) => {
          if (e.constraints) messages.push(...(Object.values(e.constraints) as string[]));
          if (e.children?.length) walk(e.children);
        });
      walk(errors);
      throw new BadRequestException(messages.length ? messages : 'Invalid send request');
    }
    return dto;
  }

  async send(user: any, id: string, dto: SendDocumentDto, files: Express.Multer.File[] = [], origin?: string) {
    const doc = await this.loadDocument(user, id);
    const companyId = doc.companyId;
    const company = await this.companyRepo.findOne({ where: { id: companyId } });
    const companyName = company?.name || 'Your company';

    // Resolve each recipient against this company's records
    const employeeIds = dto.recipients.filter((r) => r.type === 'employee').map((r) => r.employeeId!);
    const clientIds = dto.recipients.filter((r) => r.type === 'client').map((r) => r.clientId!);
    const [employees, clients] = await Promise.all([
      employeeIds.length
        ? this.employeeRepo.find({ where: { id: In(employeeIds), companyId, isDeleted: false }, relations: ['user'] })
        : Promise.resolve([] as Employee[]),
      clientIds.length
        ? this.clientRepo.find({ where: { id: In(clientIds), companyId } })
        : Promise.resolve([] as Client[]),
    ]);
    const employeeById = new Map(employees.map((e) => [e.id, e]));
    const clientById = new Map(clients.map((c) => [c.id, c]));

    const pdfByField = new Map<string, Express.Multer.File>();
    for (const f of files || []) {
      const isPdf = f.mimetype === 'application/pdf' && f.buffer?.subarray(0, 4).toString() === '%PDF';
      if (!isPdf) throw new BadRequestException(`${f.originalname || f.fieldname} is not a PDF`);
      pdfByField.set(f.fieldname, f);
    }

    // Typed addresses (not employees or clients): a daily cap per company so
    // the company mail server is not used for bulk mail.
    const typed = dto.recipients.filter((r) => r.type === 'email').length;
    if (typed) {
      const cap = this.dailyEmailCap();
      const since = new Date();
      since.setHours(0, 0, 0, 0);
      const already = await this.deliveryRepo.count({
        where: { companyId, recipientType: 'email', sentAt: MoreThanOrEqual(since) },
      });
      if (already + typed > cap) {
        throw new BadRequestException(
          `At most ${cap} typed email addresses per day (${already} used today). Pick employees or clients, or try tomorrow.`,
        );
      }
    }
    const expiresAt = this.linkExpiry(new Date());

    const rows: DocumentDelivery[] = [];
    const pdfFields: (string | undefined)[] = []; // parallel to rows
    const seen = new Set<string>();
    for (const r of dto.recipients) {
      let recipientName = r.name?.trim() || '';
      let recipientEmail: string | null = r.email?.trim().toLowerCase() || null;
      let employeeId: string | null = null;
      let userId: string | null = null;
      let clientId: string | null = null;

      if (r.type === 'employee') {
        const e = employeeById.get(r.employeeId!);
        if (!e) throw new BadRequestException('One of the employees was not found in this company');
        employeeId = e.id;
        userId = e.userId || null;
        recipientName = fullName(e.user) || recipientName;
        recipientEmail = e.user?.email?.toLowerCase() || recipientEmail;
      } else if (r.type === 'client') {
        const c = clientById.get(r.clientId!);
        if (!c) throw new BadRequestException('One of the clients was not found');
        clientId = c.id;
        recipientName = c.name || recipientName;
        recipientEmail = c.email?.toLowerCase() || recipientEmail;
      } else if (!recipientEmail) {
        throw new BadRequestException('An email address is required');
      }

      const key = `${r.type}:${employeeId || clientId || recipientEmail}`;
      if (seen.has(key)) continue;
      seen.add(key);

      pdfFields.push(r.pdfField);
      rows.push(
        this.deliveryRepo.create({
          companyId,
          documentId: doc.id,
          title: doc.title,
          category: doc.category,
          design: doc.design,
          variables: r.variables || null,
          recipientType: r.type,
          employeeId,
          userId,
          clientId,
          recipientName: recipientName || recipientEmail || 'Recipient',
          recipientEmail,
          subject: dto.subject?.trim() || null,
          message: dto.message?.trim() || null,
          accessToken: this.newToken(),
          expiresAt,
          requireAcknowledgement: !!dto.requireAcknowledgement,
          sentById: user.id,
          sentByName: fullName(user),
        }),
      );
    }

    // save() keeps order, so saved[i] still pairs with pdfFields[i]
    const saved = await this.deliveryRepo.save(rows);

    // Email
    const failed: { name: string; error: string }[] = [];
    let emailedCount = 0;
    if (dto.sendEmail) {
      const base = this.appUrl(origin);
      const sendOne = async (i: number) => {
        const row = saved[i];
        if (!row.recipientEmail) {
          row.emailError = 'No email address';
          failed.push({ name: row.recipientName, error: row.emailError });
          return;
        }
        const pdf = pdfFields[i] ? pdfByField.get(pdfFields[i]!) : undefined;
        try {
          await this.mailer.sendMail({
            to: row.recipientEmail,
            subject: row.subject || `${doc.title} from ${companyName}`,
            html: this.emailHtml({
              companyName,
              companyLogo: company?.logo || null,
              recipientName: row.recipientName,
              title: doc.title,
              message: row.message,
              link: `${base}/d/${row.accessToken}`,
              senderName: row.sentByName,
            }),
            attachments: pdf ? [{ filename: `${safeFileName(doc.title)}.pdf`, content: pdf.buffer }] : [],
          });
          row.emailed = true;
          row.emailError = null;
          emailedCount++;
        } catch (err: any) {
          row.emailError = String(err?.message || 'Email failed').slice(0, 500);
          failed.push({ name: row.recipientName, error: row.emailError });
          this.logger.warn(`Document email to ${row.recipientEmail} failed: ${row.emailError}`);
        }
      };
      // A few at a time instead of one by one.
      for (let start = 0; start < saved.length; start += 5) {
        await Promise.all(saved.slice(start, start + 5).map((_, k) => sendOne(start + k)));
      }
      await this.deliveryRepo.save(saved);
    }

    // In-app notification for employees with a login
    const userIds = saved.map((d) => d.userId).filter((v): v is string => !!v);
    await this.notifyUsers(
      companyId,
      userIds,
      `New document: ${doc.title}`,
      `${fullName(user) || 'HR'} shared a document with you.`,
      { type: 'document', documentId: doc.id, link: '/employee/documents' },
    );

    return {
      sent: saved.length,
      emailed: emailedCount,
      failed,
      deliveries: saved.map((d) => this.pickDelivery(d)),
    };
  }

  private emailHtml(p: {
    companyName: string;
    companyLogo: string | null;
    recipientName: string;
    title: string;
    message: string | null;
    link: string;
    senderName: string;
  }) {
    const msg = p.message
      ? `<p style="margin:0 0 20px;color:#334155;font-size:15px;line-height:1.6;">${escapeHtml(p.message).replace(/\n/g, '<br>')}</p>`
      : `<p style="margin:0 0 20px;color:#334155;font-size:15px;line-height:1.6;">${escapeHtml(p.companyName)} has shared a document with you.</p>`;
    const logo = p.companyLogo && /^https:\/\//.test(p.companyLogo)
      ? `<img src="${escapeHtml(p.companyLogo)}" alt="" style="height:40px;max-width:160px;object-fit:contain;margin-bottom:12px;" />`
      : '';
    return `
      <div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;padding:32px 24px;background:#ffffff;">
        ${logo}
        <p style="margin:0 0 16px;color:#0f172a;font-size:15px;">Hello ${escapeHtml(p.recipientName)},</p>
        ${msg}
        <div style="border:1px solid #e2e8f0;border-radius:10px;padding:18px 20px;margin:0 0 24px;">
          <div style="font-size:12px;color:#64748b;text-transform:uppercase;letter-spacing:.06em;">Document</div>
          <div style="font-size:17px;font-weight:700;color:#0f172a;margin-top:4px;">${escapeHtml(p.title)}</div>
        </div>
        <a href="${escapeHtml(p.link)}" style="display:inline-block;background:#0f172a;color:#ffffff;text-decoration:none;padding:11px 22px;border-radius:8px;font-weight:600;font-size:14px;">View document</a>
        <p style="margin:24px 0 0;color:#64748b;font-size:12px;line-height:1.5;">
          Sent by ${escapeHtml(p.senderName || p.companyName)} via ${escapeHtml(p.companyName)}.
          If the button does not work, open this link: <br><a href="${escapeHtml(p.link)}" style="color:#2563eb;">${escapeHtml(p.link)}</a>
        </p>
      </div>`;
  }

  private pickDelivery(d: DocumentDelivery) {
    const out: any = {};
    for (const k of LIST_DELIVERY_FIELDS) out[k] = (d as any)[k];
    return out;
  }

  async deliveries(user: any, query: { documentId?: string }) {
    const companyId = this.requireCompany(user);
    const rows = await this.deliveryRepo.find({
      where: query?.documentId ? { companyId, documentId: query.documentId } : { companyId },
      select: LIST_DELIVERY_FIELDS,
      order: { sentAt: 'DESC' },
      take: 500,
    });
    return rows;
  }

  async revoke(user: any, deliveryId: string) {
    const row = await this.deliveryRepo.findOne({ where: { id: deliveryId } });
    if (!row) throw new NotFoundException('Sent copy not found');
    this.assertSameCompany(user, row.companyId);
    if (!row.revokedAt) {
      row.revokedAt = new Date();
      await this.deliveryRepo.save(row);
    }
    return this.pickDelivery(row);
  }

  // ── Employee self-service ──────────────────────────────────────────────

  async mine(user: any) {
    const companyId = this.companyOf(user);
    const [policies, acks, received] = await Promise.all([
      companyId
        ? this.docRepo.find({
            where: { companyId, isPublished: true },
            select: ['id', 'title', 'category', 'description', 'publishedAt', 'requireAcknowledgement', 'updatedAt'],
            order: { publishedAt: 'DESC' },
          })
        : Promise.resolve([] as CompanyDocument[]),
      this.ackRepo.find({ where: { userId: user.id } }),
      this.deliveryRepo.find({
        where: { userId: user.id, revokedAt: IsNull() },
        select: ['id', 'title', 'category', 'sentAt', 'sentByName', 'viewedAt', 'acknowledgedAt', 'requireAcknowledgement', 'message'],
        order: { sentAt: 'DESC' },
      }),
    ]);
    const ackByDoc = new Map(acks.map((a) => [a.documentId, a.acknowledgedAt]));
    return {
      policies: policies.map((p) => ({ ...p, acknowledgedAt: ackByDoc.get(p.id) || null })),
      received,
    };
  }

  private async loadPublished(user: any, id: string) {
    const doc = await this.docRepo.findOne({ where: { id, isPublished: true } });
    if (!doc || doc.companyId !== this.companyOf(user)) throw new NotFoundException('Policy not found');
    return doc;
  }

  async myPolicy(user: any, id: string) {
    const doc = await this.loadPublished(user, id);
    const ack = await this.ackRepo.findOne({ where: { documentId: doc.id, userId: user.id } });
    const company = await this.companyRepo.findOne({ where: { id: doc.companyId } });
    return {
      id: doc.id,
      title: doc.title,
      category: doc.category,
      description: doc.description,
      design: doc.design,
      publishedAt: doc.publishedAt,
      updatedAt: doc.updatedAt,
      requireAcknowledgement: doc.requireAcknowledgement,
      acknowledgedAt: ack?.acknowledgedAt || null,
      companyName: company?.name || null,
      // Published policies aren't personalised: the reader fills company fields from this
      company: this.companyInfo(company),
    };
  }

  async acknowledgePolicy(user: any, id: string) {
    const doc = await this.loadPublished(user, id);
    const existing = await this.ackRepo.findOne({ where: { documentId: doc.id, userId: user.id } });
    if (existing) return { acknowledgedAt: existing.acknowledgedAt };
    const employee = await this.ownEmployee(user);
    try {
      const saved = await this.ackRepo.save(
        this.ackRepo.create({
          documentId: doc.id,
          companyId: doc.companyId,
          userId: user.id,
          employeeId: employee?.id || null,
          name: fullName(user),
        }),
      );
      return { acknowledgedAt: saved.acknowledgedAt };
    } catch {
      // Two clicks at once: the unique index kept one
      const again = await this.ackRepo.findOne({ where: { documentId: doc.id, userId: user.id } });
      return { acknowledgedAt: again?.acknowledgedAt || new Date() };
    }
  }

  private async loadMyDelivery(user: any, id: string) {
    const row = await this.deliveryRepo.findOne({ where: { id, userId: user.id, revokedAt: IsNull() } });
    if (!row) throw new NotFoundException('Document not found');
    return row;
  }

  async myReceived(user: any, id: string) {
    const row = await this.loadMyDelivery(user, id);
    if (!row.viewedAt) {
      row.viewedAt = new Date();
      await this.deliveryRepo.update(row.id, { viewedAt: row.viewedAt });
    }
    return this.viewerPayload(row);
  }

  async acknowledgeReceived(user: any, id: string) {
    const row = await this.loadMyDelivery(user, id);
    if (!row.acknowledgedAt) {
      row.acknowledgedAt = new Date();
      await this.deliveryRepo.update(row.id, { acknowledgedAt: row.acknowledgedAt, viewedAt: row.viewedAt || row.acknowledgedAt });
    }
    return { acknowledgedAt: row.acknowledgedAt };
  }

  private async viewerPayload(row: DocumentDelivery) {
    const company = await this.companyRepo.findOne({ where: { id: row.companyId } });
    return {
      id: row.id,
      title: row.title,
      category: row.category,
      design: row.design,
      variables: row.variables || {},
      recipientName: row.recipientName,
      message: row.message,
      sentAt: row.sentAt,
      sentByName: row.sentByName,
      viewedAt: row.viewedAt,
      acknowledgedAt: row.acknowledgedAt,
      requireAcknowledgement: row.requireAcknowledgement,
      companyName: company?.name || null,
      companyLogo: company?.logo || null,
    };
  }

  // ── Public link (no login) ─────────────────────────────────────────────

  /** Days a no-login link works (DOCUMENT_LINK_DAYS, default 30; 0 = never expires). */
  private linkExpiry(from: Date | null | undefined): Date | null {
    const raw = Number(process.env.DOCUMENT_LINK_DAYS ?? 30);
    const days = Number.isFinite(raw) && raw >= 0 ? raw : 30;
    if (!days || !from) return null;
    return new Date(new Date(from).getTime() + days * 24 * 60 * 60 * 1000);
  }

  /** Typed email addresses one company may send documents to per day (DOCUMENT_EMAIL_DAILY_CAP, default 500). */
  private dailyEmailCap(): number {
    const raw = Number(process.env.DOCUMENT_EMAIL_DAILY_CAP ?? 500);
    return Number.isFinite(raw) && raw > 0 ? raw : 500;
  }

  async byToken(token: string) {
    if (!/^[a-f0-9]{48}$/.test(token || '')) throw new NotFoundException('This link is not valid');
    const row = await this.deliveryRepo.findOne({ where: { accessToken: token } });
    if (!row || row.revokedAt) throw new NotFoundException('This document is no longer available');
    const expiry = row.expiresAt || this.linkExpiry(row.sentAt);
    if (expiry && expiry.getTime() < Date.now()) {
      throw new NotFoundException('This link has expired. Ask the sender for a new one.');
    }
    if (!row.viewedAt) {
      row.viewedAt = new Date();
      await this.deliveryRepo.update(row.id, { viewedAt: row.viewedAt });
    }
    const payload = await this.viewerPayload(row);
    // The public page has no use for internal ids
    const { id, ...rest } = payload;
    return rest;
  }

  // ── notifications ──────────────────────────────────────────────────────

  private async activeEmployeeUserIds(companyId: string) {
    const rows = await this.employeeRepo.find({
      where: { companyId, isDeleted: false, status: Not(In(EXITED_STATUSES)) },
      select: ['id', 'userId'],
    });
    return rows.map((r) => r.userId).filter((v): v is string => !!v);
  }

  private async notifyUsers(companyId: string, userIds: string[], title: string, message: string, metadata: any) {
    // An empty list would fan out to every employee, so stop here.
    const ids = [...new Set(userIds)];
    if (!companyId || ids.length === 0) return;
    try {
      await this.notifications.send({
        title,
        message,
        type: 'push',
        recipientFilter: 'employees',
        recipientIds: ids,
        companyId,
        metadata,
      } as any);
    } catch (err: any) {
      this.logger.warn(`Document notification failed: ${err?.message}`);
    }
  }

  // ── Branding packs (logo + signature) ──────────────────────────────────

  async listBrands(user: any) {
    const companyId = this.requireCompany(user);
    let brands = await this.brandRepo.find({
      where: { companyId },
      order: { updatedAt: 'DESC' },
    });

    // Seed a Default pack from the company's current logo/signature once.
    if (!brands.length) {
      const company = await this.companyRepo.findOne({ where: { id: companyId } });
      if (company?.logo || company?.payslipSignature) {
        const seeded = await this.brandRepo.save(
          this.brandRepo.create({
            companyId,
            name: 'Default',
            logo: company.logo || null,
            signature: company.payslipSignature || null,
            isActive: true,
            createdById: user.id,
            createdByName: fullName(user),
          }),
        );
        brands = [seeded];
      }
    }

    return brands;
  }

  async createBrand(user: any, dto: CreateDocumentBrandDto) {
    const companyId = this.requireCompany(user);
    if (!dto.logo && !dto.signature) {
      throw new BadRequestException('Upload a logo or a signature (or both)');
    }

    const existing = await this.brandRepo.count({ where: { companyId } });
    const makeActive = dto.isActive === true || existing === 0;

    if (makeActive) {
      await this.brandRepo.update({ companyId }, { isActive: false });
    }

    const brand = await this.brandRepo.save(
      this.brandRepo.create({
        companyId,
        name: dto.name.trim(),
        logo: dto.logo || null,
        signature: dto.signature || null,
        isActive: makeActive,
        createdById: user.id,
        createdByName: fullName(user),
      }),
    );

    if (makeActive) await this.syncCompanyBrand(companyId, brand);
    return brand;
  }

  async updateBrand(user: any, id: string, dto: UpdateDocumentBrandDto) {
    const brand = await this.loadBrand(user, id);
    if (dto.name !== undefined) brand.name = dto.name.trim();
    if (dto.logo !== undefined) brand.logo = dto.logo || null;
    if (dto.signature !== undefined) brand.signature = dto.signature || null;
    if (!brand.logo && !brand.signature) {
      throw new BadRequestException('A branding pack needs at least a logo or a signature');
    }
    const saved = await this.brandRepo.save(brand);
    if (saved.isActive) await this.syncCompanyBrand(saved.companyId, saved);
    return saved;
  }

  async activateBrand(user: any, id: string) {
    const brand = await this.loadBrand(user, id);
    await this.brandRepo.update({ companyId: brand.companyId }, { isActive: false });
    brand.isActive = true;
    const saved = await this.brandRepo.save(brand);
    await this.syncCompanyBrand(brand.companyId, saved);
    return saved;
  }

  async removeBrand(user: any, id: string) {
    const brand = await this.loadBrand(user, id);
    const wasActive = brand.isActive;
    const companyId = brand.companyId;
    await this.brandRepo.remove(brand);

    if (wasActive) {
      const next = await this.brandRepo.findOne({
        where: { companyId },
        order: { updatedAt: 'DESC' },
      });
      if (next) {
        next.isActive = true;
        await this.brandRepo.save(next);
        await this.syncCompanyBrand(companyId, next);
      } else {
        await this.companyRepo.update(companyId, { logo: null, payslipSignature: null } as any);
      }
    }

    return { ok: true };
  }
}
