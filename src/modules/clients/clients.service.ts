import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  OnModuleInit,
  InternalServerErrorException
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Client } from './client.entity';
import { Invoice, InvoiceItem } from '../invoices/invoice.entity';
import { Company } from '../companies/company.entity';
import { Project } from '../projects/entities/project.entity';
import { NotificationsService } from '../notifications/notifications.service';
import * as nodemailer from 'nodemailer';
import { ConfigService } from '@nestjs/config';
let chromium: any;
try {
  chromium = require('@sparticuz/chromium');
} catch {
  // Gracefully handle serverless environments without chromium
}
import { CompaniesGstService } from '../companyGstDocs/companies.Gst.service';

/** Escapes text before it goes into the PDF or email HTML. */
const esc = (v: any) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
const round2 = (n: any) => Math.round((Number(n) || 0) * 100) / 100;
const fmt = (n: any) => round2(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export const INVOICE_CURRENCIES: Record<string, string> = { INR: '₹', USD: '$', EUR: '€', GBP: '£', AED: 'AED ' };
export const INVOICE_TAX_TYPES = ['cgst_sgst', 'igst', 'none'];

export interface InvoiceFilters {
  status?: string;
  clientId?: string;
  projectId?: string;
  from?: string;
  to?: string;
  search?: string;
  overdue?: boolean;
}

const isDate = (v: any) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const addDays = (days: number) => {
  const d = new Date(Date.now() + 5.5 * 60 * 60 * 1000); // IST date
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

@Injectable()
export class ClientsService implements OnModuleInit {
  private transporter: nodemailer.Transporter;

  constructor(
    @InjectRepository(Client) private clientRepo: Repository<Client>,
    @InjectRepository(Invoice) private invoiceRepo: Repository<Invoice>,
    @InjectRepository(Company) private companyRepo: Repository<Company>,
    private readonly gstService: CompaniesGstService,
    private readonly config: ConfigService,
    private readonly notifications: NotificationsService,
  ) {
    // Same mail account as the rest of the app, from the server's environment.
    this.transporter = nodemailer.createTransport({
      host: this.config.get<string>('MAIL_HOST') || 'smtp.gmail.com',
      port: Number(this.config.get('MAIL_PORT')) || 465,
      secure: true,
      auth: {
        user: this.config.get<string>('MAIL_USER'),
        pass: this.config.get<string>('MAIL_PASS'),
      },
    });
  }

  async onModuleInit() {
    try {
      await this.transporter.verify();
      console.log(' Billing System: SMTP Verified & Ready');
    } catch (err) {
      console.error(' Billing System SMTP Failure:', err.message);
    }
  }

  // ==========================================
  //         CLIENT MANAGEMENT METHODS
  // ==========================================

  async create(clientData: Partial<Client>): Promise<Client> {
    try {
      const newClient = this.clientRepo.create({
        ...clientData,
        // Ensure budget is a number if it comes as a string from frontend
        budget: clientData.budget ? Number(clientData.budget) : 0,
        createdAt: new Date()
      });

      return await this.clientRepo.save(newClient);
    } catch (error) {
      console.error('[ClientsService] Create Client Error:', error);
      if (error instanceof ConflictException) throw error;
      throw new InternalServerErrorException(`Error saving client to database: ${error.message}`);
    }
  }

  /**
   * Clients of one company (no invoices: the detail page loads those).
   * `null` = every company (platform admins only).
   */
  async findAll(companyId: string | null): Promise<Client[]> {
    try {
      return await this.clientRepo.find({
        where: companyId ? { companyId } : {},
        order: { createdAt: 'DESC' }
      });
    } catch (error) {
      throw new InternalServerErrorException('Could not fetch clients');
    }
  }

  async findOne(id: string): Promise<Client> {
    const client = await this.clientRepo.findOne({
      where: { id },
      relations: ['invoices']
    });
    if (!client) throw new NotFoundException(`Client with ID ${id} not found`);
    return client;
  }

  async update(id: string, updateData: Partial<Client>): Promise<Client> {
    const client = await this.findOne(id);
    const updated = Object.assign(client, updateData);
    return await this.clientRepo.save(updated);
  }

  /** A client with invoices or projects is kept (they point at it); mark it inactive instead. */
  async remove(id: string): Promise<{ message: string }> {
    const client = await this.findOne(id);
    const invoices = await this.invoiceRepo.count({ where: { client: { id } } });
    const projects = await this.clientRepo.manager.getRepository(Project).count({ where: { clientId: id } });
    if (invoices || projects) {
      const parts = [invoices && `${invoices} invoice${invoices === 1 ? '' : 's'}`, projects && `${projects} project${projects === 1 ? '' : 's'}`].filter(Boolean);
      throw new ConflictException(
        `${client.name} has ${parts.join(' and ')}, so the client can't be deleted. Change the client's status instead.`,
      );
    }
    await this.clientRepo.remove(client);
    return { message: `Client ${client.name} removed successfully` };
  }

  // ==========================================
  //      INVOICE PDF
  // ==========================================

  /** The issuing company's own details for the PDF and email (never another company's). */
  private async issuer(companyId: string) {
    const [company, docs] = await Promise.all([
      this.companyRepo.findOne({ where: { id: companyId } }),
      this.gstService.findOne(companyId),
    ]);
    const name = docs?.companyName || company?.name || 'Billing';
    const addressLines = [company?.address, [company?.city, company?.postalCode].filter(Boolean).join(' - '), company?.country]
      .map((l) => (l || '').trim())
      .filter(Boolean);
    return {
      name,
      email: company?.email || this.config.get<string>('MAIL_USER') || '',
      phone: company?.phone || '',
      addressLines,
      city: company?.city || '',
      logo: typeof company?.logo === 'string' && /^https:\/\//i.test(company.logo) ? company.logo : null,
      gstNumber: docs?.gstNumber || '',
      panNumber: docs?.panNumber || '',
      bankName: docs?.bankName || '',
      accountName: docs?.accountName || '',
      accountNumber: docs?.accountNumber || '',
      ifscCode: docs?.ifscCode || '',
    };
  }

  private taxRows(invoice: Invoice, symbol: string): Array<[string, string]> {
    const rate = Number(invoice.taxRate) || 0;
    const tax = Number(invoice.taxAmount) || 0;
    if (invoice.taxType === 'igst') return [[`IGST ${rate}%`, `${symbol}${fmt(tax)}`]];
    if (invoice.taxType === 'cgst_sgst') {
      const half = round2(tax / 2);
      return [
        [`CGST ${rate / 2}%`, `${symbol}${fmt(half)}`],
        [`SGST ${rate / 2}%`, `${symbol}${fmt(round2(tax - half))}`],
      ];
    }
    return [['No GST charged', `${symbol}0.00`]];
  }

  private async generateInvoicePdf(invoice: Invoice, issuer: Awaited<ReturnType<ClientsService['issuer']>>): Promise<Buffer> {
    const symbol = INVOICE_CURRENCIES[invoice.currency || 'INR'] || '₹';
    const items = invoice.items || [];
    const isProd = process.env.NODE_ENV === 'production' || !!process.env.VERCEL;

    const puppeteer = await import('puppeteer-core');
    const browser = await puppeteer.launch({
      args: isProd ? chromium.args : ['--no-sandbox', '--disable-setuid-sandbox'],
      defaultViewport: isProd ? chromium.defaultViewport : { width: 1280, height: 720 },
      executablePath: isProd ? await chromium.executablePath() : undefined,
      headless: isProd ? chromium.headless : true,
    });

    try {
      const page = await browser.newPage();
      // Only the font and the company's own logo may load: nothing else
      // (an address typed into the invoice can't make the server fetch it).
      const allowed = ['https://fonts.googleapis.com/', 'https://fonts.gstatic.com/'];
      await page.setRequestInterception(true);
      page.on('request', (req) => {
        const url = req.url();
        if (url.startsWith('data:') || url === 'about:blank' || allowed.some((a) => url.startsWith(a)) || (issuer.logo && url === issuer.logo)) {
          req.continue();
        } else {
          req.abort();
        }
      });

      const initials = esc(issuer.name.split(/\s+/).map((w) => w[0] || '').join('').slice(0, 2).toUpperCase());
      const statusLabel = invoice.status === 'paid' ? 'PAID' : invoice.status === 'cancelled' ? 'CANCELLED' : 'DUE';
      const issued = new Date(invoice.issuedAt || Date.now()).toLocaleDateString('en-IN');
      const due = invoice.dueDate ? new Date(`${invoice.dueDate}T00:00:00`).toLocaleDateString('en-IN') : '';
      const taxNote =
        invoice.taxType === 'igst'
          ? `IGST ${Number(invoice.taxRate) || 0}% is charged on this invoice.`
          : invoice.taxType === 'cgst_sgst'
            ? `GST ${Number(invoice.taxRate) || 0}% (CGST ${(Number(invoice.taxRate) || 0) / 2}% + SGST ${(Number(invoice.taxRate) || 0) / 2}%) is charged on this invoice.`
            : 'No GST is charged on this invoice.';

      const htmlContent = `
    <!DOCTYPE html>
    <html>
    <head>
      <style>
        @import url('https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;600;700;800&display=swap');

        * { box-sizing: border-box; -webkit-print-color-adjust: exact !important; }

        body {
          font-family: 'Plus Jakarta Sans', sans-serif;
          margin: 0; padding: 0; color: #1e293b; background: white;
        }

        .navbar {
          background: #0f172a !important;
          color: white !important;
          padding: 35px 45px;
          display: grid;
          grid-template-columns: 1fr 1fr;
          align-items: center;
          border-bottom: 6px solid #f97316;
        }

        .nav-left { display: flex; align-items: center; gap: 20px; }

        .logo-square {
          width: 55px; height: 55px; background: white; color: #0f172a;
          border-radius: 12px; display: flex; align-items: center; justify-content: center;
          font-weight: 800; font-size: 18px;
        }

        .logo-square img { width: 85%; }

        .brand-info h1 { font-size: 20px; font-weight: 800; margin: 0; color: white !important; }
        .brand-info p { font-size: 10px; margin: 4px 0 0; opacity: 0.8; color: white !important; }

        .nav-right { text-align: right; font-size: 10px; line-height: 1.6; }
        .nav-right b { color: #f97316; text-transform: uppercase; letter-spacing: 0.5px; }

        .content { padding: 45px; }

        .client-strip {
          display: flex; justify-content: space-between;
          background: #f8fafc; padding: 25px; border-radius: 18px;
          border: 1px solid #e2e8f0; margin-bottom: 35px;
        }

        .strip-item label {
          display: block; font-size: 9px; font-weight: 800;
          color: #64748b; text-transform: uppercase; margin-bottom: 6px;
        }

        .strip-item h3 { margin: 0; font-size: 17px; color: #0f172a; }

        .status-tag {
          background: #fef3c7; color: #92400e; padding: 5px 12px;
          border-radius: 8px; font-size: 10px; font-weight: 800;
          margin-top: 8px; display: inline-block;
          border: 1px solid #fde68a;
        }

        table { width: 100%; border-collapse: collapse; margin-bottom: 40px; }

        th {
          background: #f8fafc !important; color: #475569; padding: 15px;
          font-size: 10px; text-align: left; text-transform: uppercase;
          border-bottom: 2px solid #e2e8f0;
        }

        td { padding: 20px 15px; border-bottom: 1px solid #f1f5f9; font-size: 14px; }

        .item-row b { font-size: 15px; color: #0f172a; }
        .phase-text { color: #64748b; font-weight: 600; }

        .bottom-section {
          display: grid; grid-template-columns: 1.3fr 1fr;
          gap: 45px; margin-top: 30px;
        }

        .account-box {
          background: #f8fafc; padding: 25px; border-radius: 15px;
          border: 1px solid #e2e8f0; font-size: 12px; line-height: 1.8;
        }

        .account-box h4 {
          color: #f97316; margin: 0 0 15px 0; font-size: 12px;
          text-transform: uppercase; border-bottom: 1px solid #e2e8f0;
          padding-bottom: 8px;
        }

        .calculation-box { background: #f8fafc; padding: 25px; border-radius: 15px; }

        .calc-row {
          display: flex; justify-content: space-between;
          padding: 10px 0; font-size: 14px; color: #475569;
        }

        .grand-total-row {
          background: #f97316 !important; color: white !important;
          padding: 18px; border-radius: 10px; font-weight: 800; font-size: 20px;
          display: flex; justify-content: space-between; margin-top: 15px;
          box-shadow: 0 4px 12px rgba(249, 115, 22, 0.2);
        }

        .footer-legal {
          text-align: center; font-size: 10px; color: #94a3b8;
          margin-top: 60px; padding-top: 25px; border-top: 1px solid #f1f5f9;
        }

        .terms-footer {
          font-size: 10px; color: #64748b; text-align: left;
          margin-bottom: 15px; line-height: 1.6;
        }
      </style>
    </head>
    <body>
      <div class="navbar">
        <div class="nav-left">
          <div class="logo-square">
            ${issuer.logo ? `<img src="${esc(issuer.logo)}">` : initials}
          </div>
          <div class="brand-info">
            <h1>${esc(issuer.name)}</h1>
            <p>GST: ${esc(issuer.gstNumber || 'N/A')}${issuer.phone ? ` | ${esc(issuer.phone)}` : ''}</p>
          </div>
        </div>
        <div class="nav-right">
          ${issuer.addressLines.length ? `<b>Address</b><br>${issuer.addressLines.map(esc).join('<br>')}<br>` : ''}
          ${issuer.email ? `Email: ${esc(issuer.email)}` : ''}${issuer.phone ? ` | Phone: ${esc(issuer.phone)}` : ''}
        </div>
      </div>

      <div class="content">
        <div class="client-strip">
          <div class="strip-item">
            <label>Billed to</label>
            <h3>${esc(invoice.clientName)}</h3>
            <span>${esc(invoice.clientEmail)}</span>
            ${invoice.clientGstNumber ? `<br><span>GSTIN: ${esc(invoice.clientGstNumber)}</span>` : ''}
          </div>
          <div class="strip-item" style="text-align: right;">
            <label>Invoice</label>
            <h3>#${esc(invoice.invoiceNumber)}</h3>
            <span>Dated: ${esc(issued)}</span><br>
            ${due ? `<span>Due by: ${esc(due)}</span><br>` : ''}
            <span class="status-tag">Status: ${statusLabel}</span>
          </div>
        </div>

        <table>
          <thead>
            <tr>
              <th style="width: 35%;">Service</th>
              <th style="width: 20%;">Phase</th>
              <th style="width: 10%;">Quantity</th>
              <th style="width: 15%;">Unit Rate</th>
              <th style="width: 20%; text-align: right;">Amount</th>
            </tr>
          </thead>
          <tbody>
            ${items.map(item => `
              <tr>
                <td class="item-row"><b>${esc(item.service)}</b></td>
                <td class="phase-text">${esc(item.phase || 'General')}</td>
                <td>${esc(item.quantity)}</td>
                <td>${symbol}${fmt(item.price)}</td>
                <td style="text-align: right; font-weight: 700;">${symbol}${fmt(item.amount)}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>

        <div class="bottom-section">
          <div class="account-box">
            <h4>Bank details for payment</h4>
            <b>Bank Name:</b> ${esc(issuer.bankName || 'N/A')}<br>
            <b>Account Name:</b> ${esc(issuer.accountName || 'N/A')}<br>
            <b>Account No:</b> ${esc(issuer.accountNumber || 'N/A')}<br>
            <b>IFSC Code:</b> ${esc(issuer.ifscCode || 'N/A')}<br>
            <b>PAN Number:</b> ${esc(issuer.panNumber || 'N/A')}
          </div>

          <div class="calculation-box">
            <div class="calc-row"><span>Sub-Total</span> <span>${symbol}${fmt(invoice.subtotal)}</span></div>
            ${this.taxRows(invoice, symbol).map(([label, value], i, all) => `
            <div class="calc-row"${i === all.length - 1 ? ' style="border-bottom: 1px solid #e2e8f0; margin-bottom: 10px;"' : ''}>
              <span>${label}</span>
              <span>${value}</span>
            </div>`).join('')}
            <div class="grand-total-row">
              <span>Grand Total</span>
              <span>${symbol}${fmt(invoice.amount)}</span>
            </div>
          </div>
        </div>

        <div class="footer-legal">
          <div class="terms-footer">
            <b>Terms & Conditions:</b><br>
            1. ${due ? `Payment is due by ${esc(due)}.` : 'Payment is due on receipt.'}<br>
            2. ${taxNote}<br>
            3. This is a computer-generated document and requires no physical signature.
          </div>
          ${esc(issuer.name)}${issuer.addressLines.length ? ` | ${issuer.addressLines.map(esc).join(', ')}` : ''}
        </div>
      </div>
    </body>
    </html>
    `;

      await page.setContent(htmlContent, {
        waitUntil: "domcontentloaded",
        timeout: 10000
      });
      const pdfBuffer = await page.pdf({
        format: 'A4',
        printBackground: true,
        margin: { top: '0px', bottom: '0px', left: '0px', right: '0px' }
      });
      return Buffer.from(pdfBuffer);
    } finally {
      await browser.close();
    }
  }

  /**
   * Saves an invoice with the company's next running number (INV-2026-00001).
   * One number at a time per company: a Postgres advisory lock is held for the
   * transaction, and a unique (companyId, invoiceNumber) index backs it up.
   */
  private async saveNumberedInvoice(companyId: string, data: Partial<Invoice>): Promise<Invoice> {
    return this.invoiceRepo.manager.transaction(async (em) => {
      if (em.connection.options.type === 'postgres') {
        await em.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`invoice-number:${companyId}`]);
      }
      const row = await em
        .getRepository(Invoice)
        .createQueryBuilder('invoice')
        .select('MAX(invoice.sequenceNo)', 'max')
        .where('invoice.companyId = :companyId', { companyId })
        .getRawOne();
      const sequenceNo = (Number(row?.max) || 0) + 1;
      const year = new Date().getFullYear();
      const invoice = em.getRepository(Invoice).create({
        ...data,
        companyId,
        sequenceNo,
        invoiceNumber: `INV-${year}-${String(sequenceNo).padStart(5, '0')}`,
      });
      return em.getRepository(Invoice).save(invoice);
    });
  }

  // ==========================================
  //      INVOICES: LIST, ONE, PAID, CANCEL
  // ==========================================

  /** The company's own invoices, newest first, with optional filters. */
  async findInvoices(companyId: string, filters: InvoiceFilters = {}): Promise<Invoice[]> {
    const qb = this.invoiceRepo
      .createQueryBuilder('invoice')
      .leftJoin('invoice.client', 'client')
      .addSelect(['client.id', 'client.name', 'client.email', 'client.company'])
      .where('invoice.companyId = :companyId', { companyId })
      .orderBy('invoice.issuedAt', 'DESC');
    const statuses = String(filters.status || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (statuses.length) qb.andWhere('LOWER(invoice.status) IN (:...statuses)', { statuses });
    if (filters.clientId) qb.andWhere('client.id = :clientId', { clientId: filters.clientId });
    if (filters.projectId) qb.andWhere('invoice.projectId = :projectId', { projectId: filters.projectId });
    if (isDate(filters.from)) qb.andWhere('invoice.issuedAt >= :from', { from: `${filters.from}T00:00:00` });
    if (isDate(filters.to)) qb.andWhere('invoice.issuedAt <= :to', { to: `${filters.to}T23:59:59.999` });
    if (filters.overdue) {
      qb.andWhere("invoice.status = 'sent'").andWhere('invoice.dueDate < :today', { today: addDays(0) });
    }
    if (filters.search) {
      qb.andWhere(
        '(invoice.invoiceNumber ILIKE :q OR invoice.clientName ILIKE :q OR invoice.clientEmail ILIKE :q OR invoice.projectName ILIKE :q)',
        { q: `%${String(filters.search).trim()}%` },
      );
    }
    return qb.getMany();
  }

  async findInvoice(companyId: string, id: string): Promise<Invoice> {
    const invoice = await this.invoiceRepo.findOne({ where: { id, companyId }, relations: ['client'] });
    if (!invoice) throw new NotFoundException('Invoice not found');
    return invoice;
  }

  /** Records that the client paid. A cancelled or already paid invoice can't be marked paid. */
  async markInvoicePaid(companyId: string, id: string, body: { paidAt?: string; note?: string } = {}) {
    const invoice = await this.findInvoice(companyId, id);
    if (invoice.status === 'paid') throw new BadRequestException('This invoice is already marked paid.');
    if (invoice.status === 'cancelled') throw new BadRequestException('A cancelled invoice cannot be marked paid.');
    const paidAt = body.paidAt ? new Date(body.paidAt) : new Date();
    if (Number.isNaN(paidAt.getTime()) || paidAt.getTime() > Date.now() + 24 * 60 * 60 * 1000) {
      throw new BadRequestException('Payment date is not valid.');
    }
    invoice.status = 'paid';
    invoice.paidAt = paidAt;
    invoice.statusNote = body.note ? String(body.note).slice(0, 500) : invoice.statusNote;
    return this.invoiceRepo.save(invoice);
  }

  /** Cancels an unpaid invoice. Its number stays used, so numbers never repeat. */
  async cancelInvoice(companyId: string, id: string, body: { reason?: string } = {}) {
    const invoice = await this.findInvoice(companyId, id);
    if (invoice.status === 'cancelled') throw new BadRequestException('This invoice is already cancelled.');
    if (invoice.status === 'paid') throw new BadRequestException('A paid invoice cannot be cancelled.');
    invoice.status = 'cancelled';
    invoice.cancelledAt = new Date();
    invoice.statusNote = body.reason ? String(body.reason).slice(0, 500) : invoice.statusNote;
    return this.invoiceRepo.save(invoice);
  }

  // ==========================================
  //      CORE ACTION: DISPATCH INVOICE
  // ==========================================

  /** Items, tax and totals worked out here from the lines (the total sent by the browser is not trusted). */
  private buildAmounts(invoiceData: any, client: Client | null) {
    const rawItems = Array.isArray(invoiceData?.items) ? invoiceData.items : [];
    const items: InvoiceItem[] = [];
    for (const raw of rawItems) {
      const service = String(raw?.service ?? '').trim().slice(0, 200);
      const quantity = Number(raw?.quantity);
      const price = Number(raw?.price);
      if (!service && !price) continue; // empty row on the form
      if (!service) throw new BadRequestException('Every invoice line needs a service name.');
      if (!Number.isFinite(quantity) || quantity <= 0) throw new BadRequestException(`Quantity for "${service}" must be more than zero.`);
      if (!Number.isFinite(price) || price < 0) throw new BadRequestException(`Price for "${service}" is not valid.`);
      const phase = raw?.phase ? String(raw.phase).trim().slice(0, 100) : null;
      items.push({ service, phase, quantity, price: round2(price), amount: round2(quantity * price) });
    }
    const subtotal = round2(items.reduce((sum, i) => sum + i.amount, 0));
    if (!items.length || subtotal <= 0) throw new BadRequestException('Add at least one invoice line with a price.');

    const code = String(invoiceData?.currency || 'INR').trim().toUpperCase();
    if (!INVOICE_CURRENCIES[code]) {
      throw new BadRequestException(`Currency ${code} is not supported. Use ${Object.keys(INVOICE_CURRENCIES).join(', ')}.`);
    }
    // Tax: the form's choice; otherwise no GST for a client abroad or a foreign
    // currency (export), else CGST + SGST.
    const abroad = !!client?.country && !/^india$/i.test(String(client.country).trim());
    let taxType = String(invoiceData?.taxType || '').toLowerCase();
    if (!INVOICE_TAX_TYPES.includes(taxType)) taxType = abroad || code !== 'INR' ? 'none' : 'cgst_sgst';
    const askedRate = Number(invoiceData?.taxRate);
    const taxRate = taxType === 'none' ? 0 : Number.isFinite(askedRate) && askedRate >= 0 && askedRate <= 100 && invoiceData?.taxRate !== '' && invoiceData?.taxRate != null ? round2(askedRate) : 18;
    const taxAmount = round2((subtotal * taxRate) / 100);

    const dueDays = Number(invoiceData?.dueDays);
    const dueDate = isDate(invoiceData?.dueDate)
      ? invoiceData.dueDate
      : addDays(Number.isFinite(dueDays) && dueDays >= 0 && dueDays <= 365 ? Math.round(dueDays) : 7);

    return {
      items,
      subtotal,
      taxType,
      taxRate,
      taxAmount,
      amount: round2(subtotal + taxAmount),
      currency: code,
      dueDate,
      clientGstNumber: invoiceData?.gstNumber ? String(invoiceData.gstNumber).trim().slice(0, 20) || null : null,
    };
  }

  /**
   * Creates the invoice as a draft, emails it, then marks it sent. If the
   * email fails the draft stays and the same invoice can be sent again
   * (POST /api/clients/invoices/:id/send) instead of making a second one.
   */
  async sendInvoice(clientId: string, companyId: string, invoiceData: any, actorUserId?: string) {
    const client = clientId && clientId !== 'null' ? await this.clientRepo.findOneBy({ id: clientId }) : null;

    const targetEmail = String(client?.email || invoiceData?.clientEmail || '').trim();
    const targetName = String(client?.name || invoiceData?.clientName || 'Valued Client').trim();
    if (!targetEmail) throw new BadRequestException('The client has no email address.');

    const amounts = this.buildAmounts(invoiceData, client);
    const draft = await this.saveNumberedInvoice(companyId, {
      ...amounts,
      status: 'draft',
      client,
      clientEmail: targetEmail,
      clientName: targetName,
      projectId: invoiceData?.projectId || null,
      projectName: invoiceData?.projectName || null,
    } as Partial<Invoice>);

    return this.dispatch(draft, companyId, actorUserId);
  }

  /** Sends (or sends again) an invoice that already exists. Nothing on it changes. */
  async resendInvoice(companyId: string, id: string, actorUserId?: string) {
    const invoice = await this.findInvoice(companyId, id);
    if (invoice.status === 'cancelled') throw new BadRequestException('A cancelled invoice cannot be sent.');
    if (!invoice.items?.length) throw new BadRequestException('This old invoice has no saved lines, so it cannot be sent again.');
    return this.dispatch(invoice, companyId, actorUserId);
  }

  private async dispatch(invoice: Invoice, companyId: string, actorUserId?: string) {
    const issuer = await this.issuer(companyId);
    const symbol = INVOICE_CURRENCIES[invoice.currency || 'INR'] || '₹';
    const firstSend = invoice.status === 'draft';
    try {
      const pdfBuffer = await this.generateInvoicePdf(invoice, issuer);
      const fromName = issuer.name.replace(/["<>\r\n]/g, '');
      const due = invoice.dueDate ? new Date(`${invoice.dueDate}T00:00:00`).toLocaleDateString('en-IN') : '';

      await this.transporter.sendMail({
        from: `"${fromName} Billing" <${this.config.get<string>('MAIL_USER')}>`,
        replyTo: issuer.email || undefined,
        to: invoice.clientEmail,
        subject: `Invoice #${invoice.invoiceNumber} from ${fromName}`,
        html: `
          <div style="font-family: sans-serif; max-width: 600px; margin: auto; border: 1px solid #e5e7eb; border-radius: 16px; overflow: hidden; background: white;">
            <div style="background: #0f172a; padding: 40px; text-align: center; border-bottom: 4px solid #f97316;">
              <h2 style="color: white; margin: 0; text-transform: uppercase; letter-spacing: 2px;">Payment Request</h2>
            </div>
            <div style="padding: 40px; color: #1f2937;">
              <p style="font-size: 16px;">Hello <b>${esc(invoice.clientName)}</b>,</p>
              <p><b>${esc(issuer.name)}</b> has sent you an invoice${invoice.projectName ? ` for ${esc(invoice.projectName)}` : ''}.</p>

              <div style="background: #f9fafb; border-radius: 12px; padding: 25px; margin: 30px 0; border: 1px solid #e5e7eb;">
                <table style="width: 100%;">
                  <tr>
                    <td style="color: #6b7280; font-size: 12px; text-transform: uppercase;">Invoice</td>
                    <td style="text-align: right; font-weight: bold;">#${esc(invoice.invoiceNumber)}</td>
                  </tr>
                  <tr>
                    <td style="color: #6b7280; font-size: 12px; text-transform: uppercase; padding-top: 10px;">Total due</td>
                    <td style="text-align: right; color: #f97316; font-size: 20px; font-weight: 800; padding-top: 10px;">${symbol}${fmt(invoice.amount)}</td>
                  </tr>
                  ${due ? `<tr>
                    <td style="color: #6b7280; font-size: 12px; text-transform: uppercase; padding-top: 10px;">Due by</td>
                    <td style="text-align: right; padding-top: 10px;">${esc(due)}</td>
                  </tr>` : ''}
                </table>
              </div>

              <div style="background: #fff9f5; border: 1px solid #ffedd5; padding: 20px; border-radius: 10px; margin-bottom: 25px;">
                <h4 style="margin: 0 0 10px 0; color: #f97316; font-size: 14px; text-transform: uppercase;">Bank details for payment</h4>
                <p style="margin: 4px 0; font-size: 13px;"><b>Bank:</b> ${esc(issuer.bankName || 'N/A')}</p>
                <p style="margin: 4px 0; font-size: 13px;"><b>Account Name:</b> ${esc(issuer.accountName || 'N/A')}</p>
                <p style="margin: 4px 0; font-size: 13px;"><b>Account No:</b> ${esc(issuer.accountNumber || 'N/A')}</p>
                <p style="margin: 4px 0; font-size: 13px;"><b>IFSC Code:</b> ${esc(issuer.ifscCode || 'N/A')}</p>
              </div>

              <p>The PDF invoice with the full list of services is attached.</p>
              ${issuer.email ? `<p>For billing questions, write to <a href="mailto:${esc(issuer.email)}">${esc(issuer.email)}</a>.</p>` : ''}

              <div style="margin-top: 40px; padding-top: 25px; border-top: 1px solid #f3f4f6; font-size: 12px; color: #9ca3af;">
                Best Regards,<br>
                <b>Finance & Billing Team</b><br>
                ${esc(issuer.name)}${issuer.city ? ` | ${esc(issuer.city)}` : ''}
              </div>
            </div>
          </div>
        `,
        attachments: [{
          filename: `Invoice_${invoice.invoiceNumber}.pdf`,
          content: pdfBuffer,
        }],
      });
    } catch (e) {
      console.error('[ClientsService] Invoice email failed:', e?.message);
      throw new BadRequestException({
        message: `Invoice #${invoice.invoiceNumber} is saved${firstSend ? ' as a draft' : ''} but the email could not be sent: ${e?.message}. Send it again from the invoice list.`,
        invoiceId: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
      });
    }

    if (invoice.status === 'draft') invoice.status = 'sent';
    invoice.sentAt = new Date();
    const saved = await this.invoiceRepo.save(invoice);

    // A record for the company's admins (not the person who sent it).
    this.notifications
      .send({
        title: `Invoice #${invoice.invoiceNumber} ${firstSend ? 'sent' : 'sent again'}`,
        message: `${symbol}${fmt(invoice.amount)} invoice to ${invoice.clientName || invoice.clientEmail}.`,
        type: 'push',
        recipientFilter: 'admin',
        companyId,
        excludeUserIds: actorUserId ? [actorUserId] : [],
        metadata: { type: 'INVOICE_SENT', invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, click_action: '/clients' },
      })
      .catch((err) => console.error('[ClientsService] Invoice notification failed:', err?.message));

    return saved;
  }
}
