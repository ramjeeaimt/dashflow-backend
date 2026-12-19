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
    return this.employeeService.create(createEmployeeDto);
  }


  @Post('sync-roles')
  @CheckAbilities({ action: Action.Update, subject: 'employee' })
  async syncRoles(@Body('companyId') companyId: string, @Request() req: any) {
    return this.employeeService.fixEmployeeRoles((isPlatformAdmin(req.user) ? companyId : companyIdOf(req.user)) || undefined);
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
    const isSuperAdmin = user && ['admin@difmo.com', 'info@difmo.com', 'hello@system.com'].includes(user.email);
    const finalCompanyId = (!isSuperAdmin && user?.company?.id) ? user.company.id : companyId;
    const count = await this.employeeService.count(finalCompanyId);
    const active = finalCompanyId ? await this.employeeService.countActiveByCompany(finalCompanyId) : count;
    const former = Math.max(0, count - active);
    return { count, total: count, active, former };
  }

  @Get('last-code')
  @CheckAbilities({ action: Action.Read, subject: 'employee' })
  async getLastCode(@Query('companyId') companyId?: string, @Request() req?: any) {
    const user = req?.user;
    const isSuperAdmin = user && ['admin@difmo.com', 'info@difmo.com', 'hello@system.com'].includes(user.email);
    const finalCompanyId = (!isSuperAdmin && user?.company?.id) ? user.company.id : companyId;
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
    if (!isSuperAdmin && user?.company?.id) {
      query.companyId = user.company.id;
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
    await this.inMyCompany(id, req);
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
