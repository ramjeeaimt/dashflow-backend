import {
  Controller,
  Get,
  Patch,
  Body,
  Param,
  UseGuards,
  Request,
  ForbiddenException,
} from '@nestjs/common';
import { CompaniesGstService } from './companies.Gst.service';
import { CompanyDocsDto } from './dto/companyGst.dto';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { companyIdOf, isCompanyAdmin, isPlatformAdmin } from '../../common/platform';
import { AuditLogService } from '../audit-logs/audit-log.service';

/**
 * A company's tax and bank details (GST, PAN, account, IFSC). `:id` is the
 * company id. Members of that company may read them; only its admin may
 * change them, because invoices and payouts use this bank account.
 */
@Controller('companies')
@UseGuards(JwtAuthGuard)
export class CompaniesController {
  constructor(
    private readonly companiesService: CompaniesGstService,
    private readonly auditLogs: AuditLogService,
  ) {}

  private assertOwnCompany(user: any, id: string) {
    if (isPlatformAdmin(user)) return;
    if (!id || companyIdOf(user) !== id) {
      throw new ForbiddenException('You can only see your own company details.');
    }
  }

  @Get(':id')
  async getCompany(@Param('id') id: string, @Request() req: any) {
    this.assertOwnCompany(req.user, id);
    return this.companiesService.findOne(id);
  }

  @Patch(':id')
  async updateDocs(@Param('id') id: string, @Body() dto: CompanyDocsDto, @Request() req: any) {
    this.assertOwnCompany(req.user, id);
    if (!isCompanyAdmin(req.user)) {
      throw new ForbiddenException('Only a company admin can change tax and bank details.');
    }
    const saved = await this.companiesService.update(id, dto);
    // Payouts and invoices use this bank account: every change is on record
    // (which fields changed, never the numbers themselves).
    this.auditLogs
      .log(req.user.id, 'COMPANY_BANK_DETAILS_UPDATED', 'company', { companyId: id, fields: Object.keys(dto || {}) }, req.ip, id)
      .catch(() => undefined);
    return saved;
  }
}
