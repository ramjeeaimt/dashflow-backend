import {
  Controller,
  Get,
  Post,
  Put,
  Body,
  Param,
  Patch,
  Delete,
  UseGuards,
  Request,
  ForbiddenException,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { CompanyService } from './company.service';
import { CreateCompanyDto } from './dto/create-company.dto';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { isPlatformAdmin, isCompanyAdmin, companyIdOf, rolesInCompany } from '../../common/platform';
import { AuditLogService } from '../audit-logs/audit-log.service';

// Roles that may change their own company's settings and holiday calendar.
const SETTINGS_ROLES = ['admin', 'hr', 'hr manager', 'ceo', 'cfo'];

// Office point for the check-in location check: [min, max] per field.
// null (or an empty string) clears a field; no office point = no location check.
const OFFICE_FIELDS: Record<string, [number, number]> = {
  officeLatitude: [-90, 90],
  officeLongitude: [-180, 180],
  officeRadiusMeters: [25, 5000],
};

/** Checks and normalises the office fields in place; only a company admin may send them. */
function cleanOfficeFields(body: any, req: any) {
  const keys = Object.keys(OFFICE_FIELDS).filter((k) => body && k in body);
  if (!keys.length) return;
  if (!isPlatformAdmin(req.user) && !isCompanyAdmin(req.user)) {
    throw new ForbiddenException("Only your company's admin can change the office location.");
  }
  for (const k of keys) {
    const raw = body[k];
    if (raw === null || raw === undefined || raw === '') {
      body[k] = null;
      continue;
    }
    const n = Number(raw);
    const [min, max] = OFFICE_FIELDS[k];
    if (!Number.isFinite(n) || n < min || n > max) {
      throw new BadRequestException(`${k} must be a number from ${min} to ${max}, or empty.`);
    }
    body[k] = k === 'officeRadiusMeters' ? Math.round(n) : n;
  }
  // A point needs both halves: one without the other would never match anyone.
  const lat = 'officeLatitude' in body ? body.officeLatitude : undefined;
  const lng = 'officeLongitude' in body ? body.officeLongitude : undefined;
  if (lat !== undefined && lng !== undefined && (lat === null) !== (lng === null)) {
    throw new BadRequestException('Give both latitude and longitude, or clear both.');
  }
}

/**
 * Companies. Platform admins manage every company (list, plan, block, delete).
 * Members read their own company; its admins (and HR) change its settings.
 * Subscription and status fields only ever change through the platform routes.
 */
@Controller('system-company')
@UseGuards(JwtAuthGuard)
export class CompanyController {
  constructor(
    private readonly companyService: CompanyService,
    private readonly auditLogs: AuditLogService,
  ) { }

  /** Platform actions on a company are written to the audit log (never blocks the action). */
  private audit(req: any, action: string, companyId: string, details: Record<string, any> = {}) {
    if (!req.user?.id) return;
    this.auditLogs
      .log(req.user.id, action, 'company', { companyId, ...details }, req.ip, companyId)
      .catch(() => undefined);
  }

  private platformOnly(req: any) {
    if (!isPlatformAdmin(req.user)) throw new ForbiddenException('Platform admin access required.');
  }

  /** The id must be the caller's own company (platform admins: any). */
  private own(id: string, req: any) {
    if (isPlatformAdmin(req.user)) return;
    if (!id || id !== companyIdOf(req.user)) throw new NotFoundException('Company not found');
  }

  /** Only roles of the active company count: an HR or admin role elsewhere does not. */
  private canEditSettings(req: any) {
    return (
      isCompanyAdmin(req.user) ||
      rolesInCompany(req.user).some((r: any) => SETTINGS_ROLES.includes(String(r?.name || '').trim().toLowerCase()))
    );
  }

  private ownForWrite(id: string, req: any) {
    this.own(id, req);
    if (!isPlatformAdmin(req.user) && !this.canEditSettings(req)) {
      throw new ForbiddenException("Only your company's admins can change company settings.");
    }
  }

  // ── Platform ──────────────────────────────────────────────────────
  @Post()
  create(@Body() createCompanyDto: CreateCompanyDto, @Request() req: any) {
    this.platformOnly(req);
    return this.companyService.create(createCompanyDto);
  }

  @Get()
  findAll(@Request() req: any) {
    this.platformOnly(req);
    return this.companyService.listForPlatform();
  }

  @Patch(':id/subscription')
  updateSubscription(@Param('id') id: string, @Body() body: any, @Request() req: any) {
    this.platformOnly(req);
    return this.companyService
      .updateSubscription(id, body || {}, {
        id: req.user?.id,
        email: req.user?.email,
        name: `${req.user?.firstName || ''} ${req.user?.lastName || ''}`.trim(),
      })
      .then((result) => {
        this.audit(req, 'COMPANY_SUBSCRIPTION', id, {
          action: body?.action || null, plan: body?.plan || null, months: body?.months || null,
          days: body?.days ?? body?.extraDays ?? null,
        });
        return result;
      });
  }

  @Patch(':id/block')
  block(@Param('id') id: string, @Request() req: any) {
    this.platformOnly(req);
    return this.companyService.block(id, req.user?.id).then(() => {
      this.audit(req, 'COMPANY_BLOCKED', id);
      return { id, status: 'blocked' };
    });
  }

  @Patch(':id/unblock')
  unblock(@Param('id') id: string, @Request() req: any) {
    this.platformOnly(req);
    return this.companyService.unblock(id).then(() => {
      this.audit(req, 'COMPANY_UNBLOCKED', id);
      return { id, status: 'active' };
    });
  }

  @Patch(':id/restore')
  restore(@Param('id') id: string, @Request() req: any) {
    this.platformOnly(req);
    return this.companyService.restore(id).then(() => {
      this.audit(req, 'COMPANY_RESTORED', id);
      return { id, isDeleted: false };
    });
  }

  @Delete(':id')
  remove(@Param('id') id: string, @Request() req: any) {
    this.platformOnly(req);
    return this.companyService.softDelete(id).then(() => {
      this.audit(req, 'COMPANY_DELETED', id);
      return { id, isDeleted: true };
    });
  }

  // ── Own subscription ──────────────────────────────────────────────
  @Get('me/subscription')
  mySubscription(@Request() req: any) {
    const companyId = companyIdOf(req.user);
    if (!companyId) throw new ForbiddenException('This account is not attached to a company.');
    return this.companyService.getSubscription(companyId, isCompanyAdmin(req.user));
  }

  @Post('me/subscription/request')
  requestPackage(@Body() body: any, @Request() req: any) {
    const companyId = companyIdOf(req.user);
    if (!companyId) throw new ForbiddenException('This account is not attached to a company.');
    if (!isCompanyAdmin(req.user)) throw new ForbiddenException('Only a company admin can request a package.');
    return this.companyService.requestPackage(companyId, body, {
      name: `${req.user?.firstName || ''} ${req.user?.lastName || ''}`.trim() || req.user?.email,
      email: req.user?.email,
    });
  }

  @Delete('me/subscription/request')
  cancelRequest(@Request() req: any) {
    const companyId = companyIdOf(req.user);
    if (!companyId) throw new ForbiddenException('This account is not attached to a company.');
    if (!isCompanyAdmin(req.user)) throw new ForbiddenException('Only a company admin can do this.');
    return this.companyService.cancelRequest(companyId, req.user?.email);
  }

  // ── Holiday calendar ──────────────────────────────────────────────
  @Get('id/:id/holidays')
  getHolidaysById(@Param('id') id: string, @Request() req: any) {
    this.own(id, req);
    return this.companyService.getHolidays(id);
  }

  @Get(':id/holidays')
  getHolidays(@Param('id') id: string, @Request() req: any) {
    this.own(id, req);
    return this.companyService.getHolidays(id);
  }

  @Post(':id/holidays')
  addHoliday(@Param('id') id: string, @Body() holidayDto: any, @Request() req: any) {
    this.ownForWrite(id, req);
    return this.companyService.addHoliday(id, holidayDto);
  }

  @Put(':id/holidays')
  setHolidays(@Param('id') id: string, @Body() body: { holidays: any[] }, @Request() req: any) {
    this.ownForWrite(id, req);
    return this.companyService.bulkSaveHolidays(id, body?.holidays || []);
  }

  @Patch(':id/holidays/:holidayId')
  updateHoliday(@Param('id') id: string, @Param('holidayId') holidayId: string, @Body() holidayDto: any, @Request() req: any) {
    this.ownForWrite(id, req);
    return this.companyService.updateHoliday(id, holidayId, holidayDto);
  }

  @Delete(':id/holidays/:holidayId')
  deleteHoliday(@Param('id') id: string, @Param('holidayId') holidayId: string, @Request() req: any) {
    this.ownForWrite(id, req);
    return this.companyService.deleteHoliday(id, holidayId);
  }

  // ── Company record ────────────────────────────────────────────────
  @Get('id/:id')
  findById(@Param('id') id: string, @Request() req: any) {
    this.own(id, req);
    // Payment history and alert email lists only for those who edit settings.
    return this.companyService.findForSettings(id, isPlatformAdmin(req.user) || this.canEditSettings(req));
  }

  @Get(':email')
  findOne(@Param('email') email: string, @Request() req: any) {
    this.platformOnly(req);
    return this.companyService.findByEmail(email);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() updateCompanyDto: any, @Request() req: any) {
    this.ownForWrite(id, req);
    cleanOfficeFields(updateCompanyDto, req);
    // Plan and status change only through their own routes (even for the
    // platform), so every change lands in the subscription history.
    return this.companyService.updateSettings(id, updateCompanyDto);
  }
}
