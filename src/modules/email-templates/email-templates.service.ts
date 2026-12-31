import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { EmailTemplate } from './email-template.entity';
import { safeLink, sanitizeHtml } from '../notifications/html-sanitize';

/** Fields a company may set on its own template. Never id or companyId. */
const TEXT_FIELDS = [
  'name',
  'title',
  'type',
  'signatureTeam',
  'signatureDept',
  'signatureRole',
  'signatureCompany',
  'signatureMeetText',
  'signatureEmail',
  'signatureAddress',
  'signatureWebsite',
] as const;
const LINK_FIELDS = ['signatureMeetLink', 'signatureWebsiteLink'] as const;

@Injectable()
export class EmailTemplatesService {
  constructor(
    @InjectRepository(EmailTemplate)
    private emailTemplateRepository: Repository<EmailTemplate>,
  ) {}

  /** Keeps only known fields; template HTML is cleaned of script. */
  private clean(data: Partial<EmailTemplate> = {}): Partial<EmailTemplate> {
    const out: Partial<EmailTemplate> = {};
    for (const key of TEXT_FIELDS) {
      if ((data as any)[key] !== undefined) (out as any)[key] = (data as any)[key] == null ? null : String((data as any)[key]);
    }
    for (const key of LINK_FIELDS) {
      if ((data as any)[key] !== undefined) (out as any)[key] = (data as any)[key] == null ? null : safeLink((data as any)[key]);
    }
    if (data.message !== undefined) out.message = sanitizeHtml(data.message);
    return out;
  }

  async create(companyId: string, templateData: Partial<EmailTemplate>): Promise<EmailTemplate> {
    const template = this.emailTemplateRepository.create({
      ...this.clean(templateData),
      companyId,
    });
    return this.emailTemplateRepository.save(template);
  }

  async findAll(companyId: string): Promise<EmailTemplate[]> {
    return this.emailTemplateRepository.find({
      where: { companyId },
      order: { createdAt: 'DESC' },
    });
  }

  /** Only the caller's company: another company's id reads as not found. */
  async findOne(id: string, companyId: string): Promise<EmailTemplate> {
    const template = await this.emailTemplateRepository.findOne({ where: { id, companyId } });
    if (!template) {
      throw new NotFoundException(`EmailTemplate with ID ${id} not found`);
    }
    return template;
  }

  async update(id: string, companyId: string, updateData: Partial<EmailTemplate>): Promise<EmailTemplate> {
    const template = await this.findOne(id, companyId);
    Object.assign(template, this.clean(updateData));
    template.companyId = companyId;
    return this.emailTemplateRepository.save(template);
  }

  async remove(id: string, companyId: string): Promise<void> {
    const template = await this.findOne(id, companyId);
    await this.emailTemplateRepository.remove(template);
  }
}
