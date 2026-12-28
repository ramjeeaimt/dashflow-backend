import { isPlatformAdmin, companyIdOf } from '../../common/platform';
import { Patch,
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  Request,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { EmployeeService } from './employee.service';
import { MailService } from '../mail/mail.service';
import { CreateEmployeeDto, UpdateEmployeeDto } from './dto/employee.dto';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Action } from '../access-control/ability.factory';
import { CheckAbilities } from '../access-control/abilities.decorator';
import { AbilitiesGuard } from '../access-control/abilities.guard';

@Controller('employees')
@UseGuards(JwtAuthGuard, AbilitiesGuard)
export class EmployeeController {
  constructor(
    private readonly employeeService: EmployeeService,
    private readonly mailService: MailService,
  ) { }

  /** Can this user see every employee of their company (not just themself)? */
  private canViewAll(user: any) {
    return isPlatformAdmin(user) || (user?.roles || []).some((role: any) =>
      ['super admin', 'admin', 'ceo', 'cfo', 'manager', 'hr'].includes(String(role?.name || '').toLowerCase()),
    );
  }

  /** Loads an employee of the caller's own company, or 404s. */
  private async inMyCompany(id: string, req: any) {
    const employee = await this.employeeService.findOne(id);
    if (!employee) throw new NotFoundException('Employee not found');
    if (!isPlatformAdmin(req.user) && employee.companyId !== companyIdOf(req.user)) {
      throw new NotFoundException('Employee not found');
    }
    return employee;
  }

  @Post()
  @CheckAbilities({ action: Action.Create, subject: 'employee' })
  async create(@Body() createEmployeeDto: CreateEmployeeDto, @Request() req: any) {
    // A company admin always adds people to their own company.
    if (!isPlatformAdmin(req.user) || !createEmployeeDto.companyId) {
      const companyId = companyIdOf(req.user);
      if (!companyId) throw new ForbiddenException('This account is not attached to a company.');
      createEmployeeDto.companyId = companyId;
    }
    await this.employeeService.assertMayGrant(req.user, createEmployeeDto);
    return this.employeeService.create(createEmployeeDto);
  }

  @Post('invite')
  @CheckAbilities({ action: Action.Create, subject: 'employee' })
  async inviteMember(
    @Body()
    body: {
      email: string;
      firstName: string;
      lastName?: string;
      roleIds?: string[];
      departmentId?: string;
      designationId?: string;
      customMessage?: string;
    },
    @Request() req: any,
  ) {
    const companyId = companyIdOf(req.user);
    if (!companyId) throw new ForbiddenException('This account is not attached to a company.');
    const email = (body?.email || '').trim().toLowerCase();
    const firstName = (body?.firstName || '').trim();
    const lastName = (body?.lastName || '').trim();
    if (!email || !firstName) {
      throw new ForbiddenException('Email and first name are required to send an invite.');
    }

    await this.employeeService.assertMayGrant(req.user, { roleIds: body?.roleIds });

    const tempPassword = `Dash@${Math.floor(100000 + Math.random() * 900000)}`;
    const employeeCode = `INV-${Math.floor(1000 + Math.random() * 9000)}`;

    const created = await this.employeeService.create({
      email,
      firstName,
      lastName: lastName || '-',
      password: tempPassword,
      employeeCode,
      companyId,
      roleIds: Array.isArray(body?.roleIds) && body.roleIds.length > 0 ? body.roleIds : undefined,
      departmentId: body?.departmentId || undefined,
      designationId: body?.designationId || undefined,
    } as any);

    const inviterName =
      [req.user?.firstName, req.user?.lastName].filter(Boolean).join(' ').trim() || req.user?.email || 'Your Admin';
    const companyName = req.user?.company?.name || 'DashFlow Workspace';
    const loginUrl = 'https://dashflow-frontend.vercel.app/login';
    const noteHtml = body?.customMessage?.trim()
      ? `<p style="margin:12px 0;padding:12px;background:#f8fafc;border-left:3px solid #6366f1;color:#334155;font-size:13px;">${body.customMessage.trim()}</p>`
      : '';

    const html = `<div style="font-family:Inter,Arial,sans-serif;max-width:580px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
  <div style="background:#0f172a;padding:20px 24px;color:#ffffff;">
    <h2 style="margin:0;font-size:18px;font-weight:700;">You're invited to ${companyName}</h2>
    <p style="margin:4px 0 0;font-size:13px;color:#94a3b8;">DashFlow Workspace Invitation</p>
  </div>
  <div style="padding:24px;color:#334155;font-size:14px;line-height:1.6;">
    <p style="margin:0 0 12px;">Hi <strong>${firstName}</strong>,</p>
    <p style="margin:0 0 14px;"><strong>${inviterName}</strong> has invited you to join <strong>${companyName}</strong> on DashFlow.</p>
    ${noteHtml}
    <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:14px 16px;margin:16px 0;font-size:13px;">
      <p style="margin:4px 0;"><strong>Login URL:</strong> <a href="${loginUrl}" style="color:#2563eb;">${loginUrl}</a></p>
      <p style="margin:4px 0;"><strong>Email:</strong> ${email}</p>
      <p style="margin:4px 0;"><strong>Temporary Password:</strong> <code style="background:#e2e8f0;padding:2px 6px;border-radius:4px;">${tempPassword}</code></p>
    </div>
    <p style="margin:14px 0 0;font-size:12px;color:#64748b;">Please log in and change your password from your profile settings.</p>
  </div>
</div>`;

    let emailSent = true;
    try {
      await this.mailService.sendCustomEmail({
        to: email,
        subject: `Invitation to join ${companyName} on DashFlow`,
        html,
      });
    } catch {
      emailSent = false;
    }

    return {
      success: true,
      employee: created,
      email,
      tempPassword,
      emailSent,
    };
  }


  @Post('sync-roles')
  @CheckAbilities({ action: Action.Update, subject: 'employee' })
  async syncRoles(@Body('companyId') companyId: string, @Request() req: any) {
    const scope = isPlatformAdmin(req.user) ? companyId : companyIdOf(req.user);
    if (!scope && !isPlatformAdmin(req.user)) throw new ForbiddenException('No active company.');
    return this.employeeService.fixEmployeeRoles(scope || undefined);
  }

  @Post('bulk-managers')
  @CheckAbilities({ action: Action.Update, subject: 'employee' })
  async bulkManagers(@Body('employeeIds') ids: string[], @Request() req: any) {
    const mine: string[] = [];
    for (const id of Array.isArray(ids) ? ids : []) {
      try {
        await this.inMyCompany(id, req);
        mine.push(id);
      } catch {
        /* skip other companies' people */
      }
    }
    return this.employeeService.bulkAssignManagers(mine);
  }

  @Delete(':id/manager-role')
  @CheckAbilities({ action: Action.Update, subject: 'employee' })
  async revokeManager(@Param('id') id: string, @Request() req: any) {
    await this.inMyCompany(id, req);
    return this.employeeService.revokeManagerRole(id);
  }

  @Get('stats/count')
  @CheckAbilities({ action: Action.Read, subject: 'employee' })
  async getCount(@Query('companyId') companyId?: string, @Request() req?: any) {
    const user = req?.user;
    const finalCompanyId = (isPlatformAdmin(user) && companyId) || companyIdOf(user);
    if (!finalCompanyId) throw new ForbiddenException('No active company.');
    const count = await this.employeeService.count(finalCompanyId);
    const active = finalCompanyId ? await this.employeeService.countActiveByCompany(finalCompanyId) : count;
    const former = Math.max(0, count - active);
    return { count, total: count, active, former };
  }

  @Get('last-code')
  @CheckAbilities({ action: Action.Read, subject: 'employee' })
  async getLastCode(@Query('companyId') companyId?: string, @Request() req?: any) {
    const user = req?.user;
    const finalCompanyId = (isPlatformAdmin(user) && companyId) || companyIdOf(user);
    if (!finalCompanyId) throw new ForbiddenException('No active company.');
    return this.employeeService.getLastEmployeeCode(finalCompanyId);
  }

  @Get()
  async findAll(@Query() query: any, @Request() req: any) {
    const user = req.user;
    const isSuperAdmin = isPlatformAdmin(user);
    const canViewAll = this.canViewAll(user);

    // If not admin/management, they can ONLY read their own record
    if (!canViewAll) {
      if (!query.userId || query.userId !== user.id) {
        throw new ForbiddenException('You can only access your own employee record.');
      }
    }

    // Force filtering by logged-in user's active company
    if (!isSuperAdmin) {
      const companyId = companyIdOf(user);
      if (!companyId) throw new ForbiddenException('No active company.');
      query = { ...query, companyId };
    }

    const employees = await this.employeeService.findAll(query);
    return employees.map((emp) => this.transformEmployee(emp));
  }

  @Get(':id')
  @CheckAbilities({ action: Action.Read, subject: 'employee' })
  async findOne(@Param('id') id: string, @Request() req: any) {
    const employee = await this.inMyCompany(id, req);
    if (!this.canViewAll(req.user) && employee.userId !== req.user?.id) {
      throw new ForbiddenException('You can only view your own employee record.');
    }
    return this.transformEmployee(employee);
  }

  @Put(':id')
  @CheckAbilities({ action: Action.Update, subject: 'employee' })
  async update(
    @Param('id') id: string,
    @Body() updateEmployeeDto: UpdateEmployeeDto,
    @Request() req: any,
  ) {
    const target = await this.inMyCompany(id, req);
    await this.employeeService.assertMayGrant(req.user, updateEmployeeDto, target);
    if (!isPlatformAdmin(req.user)) delete (updateEmployeeDto as any).companyId;
    const employee = await this.employeeService.update(id, updateEmployeeDto);
    return employee ? this.transformEmployee(employee) : null;
  }

  private transformEmployee(emp: any) {
    return {
      ...emp,
      user: emp.user
        ? {
          id: emp.user.id,
          email: emp.user.email,
          firstName: emp.user.firstName,
          lastName: emp.user.lastName,
          name: `${emp.user.firstName || ''} ${emp.user.lastName || ''}`.trim(),
          phone: emp.user.phone,
          isActive: emp.user.isActive,
          roles: emp.user.roles?.map((r) => ({
            id: r.id,
            name: r.name,
            permissions: r.permissions,
          })),
          permissions: emp.user.permissions,
        }
        : null,
      company: emp.company
        ? {
          id: emp.company.id,
          name: emp.company.name,
        }
        : null,
      department: emp.department
        ? {
          id: emp.department.id,
          name: emp.department.name,
        }
        : null,
      designation: emp.designation
        ? {
          id: emp.designation.id,
          name: emp.designation.name,
        }
        : null,
    };
  }

  @Patch(':id/status')
  @CheckAbilities({ action: Action.Update, subject: 'employee' })
  async setStatus(@Param('id') id: string, @Body('status') status: string, @Request() req: any) {
    await this.inMyCompany(id, req);
    return this.employeeService.setStatus(id, status);
  }

  @Post(':id/send-revision-email')
  @CheckAbilities({ action: Action.Update, subject: 'employee' })
  async sendRevisionEmail(
    @Param('id') id: string,
    @Body() body: { to?: string; subject?: string; html?: string },
    @Request() req: any,
  ) {
    const employee = await this.inMyCompany(id, req);
    const fallbackEmail = (employee as any)?.user?.email || (employee as any)?.email || (employee as any)?.personalEmail || '';
    const to = (body?.to || fallbackEmail).trim();
    const subject = (body?.subject || '').trim();
    const html = (body?.html || '').trim();
    if (!to) throw new ForbiddenException('Recipient email address is required.');
    if (!subject || !html) throw new ForbiddenException('Email subject and body are required.');
    await this.mailService.sendCustomEmail({ to, subject, html });
    return { success: true, to };
  }

  @Delete(':id')
  @CheckAbilities({ action: Action.Delete, subject: 'employee' })
  async remove(@Param('id') id: string, @Request() req: any) {
    await this.inMyCompany(id, req);
    return this.employeeService.remove(id);
  }
}
