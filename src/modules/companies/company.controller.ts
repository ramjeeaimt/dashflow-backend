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
} from '@nestjs/common';
import { CompanyService } from './company.service';
import { CreateCompanyDto } from './dto/create-company.dto';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { isPlatformAdmin, isCompanyAdmin, companyIdOf } from '../../common/platform';

// Roles that may change their own company's settings and holiday calendar.
const SETTINGS_ROLES = ['admin', 'hr', 'hr manager', 'ceo', 'cfo'];

/**
 * Companies. Platform admins manage every company (list, plan, block, delete).
 * Members read their own company; its admins (and HR) change its settings.
 * Subscription and status fields only ever change through the platform routes.
 */
@Controller('system-company')
@UseGuards(JwtAuthGuard)
export class CompanyController {
  constructor(private readonly companyService: CompanyService) { }

  private platformOnly(req: any) {
    if (!isPlatformAdmin(req.user)) throw new ForbiddenException('Platform admin access required.');
  }

  /** The id must be the caller's own company (platform admins: any). */
  private own(id: string, req: any) {
    if (isPlatformAdmin(req.user)) return;
    if (!id || id !== companyIdOf(req.user)) throw new NotFoundException('Company not found');
  }

  private canEditSettings(req: any) {
    return (
      isCompanyAdmin(req.user) ||
      (req.user?.roles || []).some((r: any) => SETTINGS_ROLES.includes(String(r?.name || '').trim().toLowerCase()))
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
    return this.companyService.updateSubscription(id, body || {}, {
      email: req.user?.email,
      name: `${req.user?.firstName || ''} ${req.user?.lastName || ''}`.trim(),
    });
  }

  @Patch(':id/block')
  block(@Param('id') id: string, @Request() req: any) {
    this.platformOnly(req);
    return this.companyService.block(id).then(() => ({ id, status: 'blocked' }));
  }

  @Patch(':id/unblock')
  unblock(@Param('id') id: string, @Request() req: any) {
    this.platformOnly(req);
    return this.companyService.unblock(id).then(() => ({ id, status: 'active' }));
  }

  @Patch(':id/restore')
  restore(@Param('id') id: string, @Request() req: any) {
    this.platformOnly(req);
    return this.companyService.restore(id).then(() => ({ id, isDeleted: false }));
  }

  @Delete(':id')
  remove(@Param('id') id: string, @Request() req: any) {
    this.platformOnly(req);
    return this.companyService.softDelete(id).then(() => ({ id, isDeleted: true }));
  }

  // ── Own subscription ──────────────────────────────────────────────
  @Get('me/subscription')
  mySubscription(@Request() req: any) {
    const companyId = companyIdOf(req.user);
    if (!companyId) throw new ForbiddenException('This account is not attached to a company.');
    return this.companyService.getSubscription(companyId);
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
    return this.companyService.findForSettings(id);
  }

  @Get(':email')
  findOne(@Param('email') email: string, @Request() req: any) {
    this.platformOnly(req);
    return this.companyService.findByEmail(email);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() updateCompanyDto: any, @Request() req: any) {
    this.ownForWrite(id, req);
    // Plan and status change only through their own routes (even for the
    // platform), so every change lands in the subscription history.
    return this.companyService.updateSettings(id, updateCompanyDto);
  }
}
