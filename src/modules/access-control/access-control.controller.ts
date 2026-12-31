import {
  Controller,
  Get,
  Post,
  Body,
  Put,
  Delete,
  Param,
  Query,
  UseGuards,
  Request,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import {
  isPlatformAdmin,
  isReservedRoleName,
  companyIdOf,
  isCompanyAdmin,
  canFlagAdmin,
} from '../../common/platform';
import { AuditLogService } from '../audit-logs/audit-log.service';
import { AccessControlService } from './access-control.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AbilitiesGuard } from './abilities.guard';
import { CheckAbilities } from './abilities.decorator';
import { Action } from './ability.factory';

// Roles & permissions are administrative data. Reads require `read access-control`
// and every mutation requires `manage access-control`; admins get both via the
// manage-all bypass. Plain employees have neither, so they are denied — this
// closes the hole where any authenticated user could read (and potentially
// create) roles and permissions.
@Controller('access-control')
@UseGuards(JwtAuthGuard, AbilitiesGuard)
export class AccessControlController {
  constructor(
    private readonly accessControlService: AccessControlService,
    private readonly auditLogs: AuditLogService,
  ) { }

  /** Role and permission changes are written to the audit log (never blocks the change). */
  private audit(req: any, action: string, details: Record<string, any>) {
    if (!req.user?.id) return;
    this.auditLogs
      .log(req.user.id, action, 'access-control', details, req.ip, details.companyId ?? companyIdOf(req.user))
      .catch(() => undefined);
  }

  /**
   * The "Admin role" tick: only a company admin (or the platform) may set or
   * clear it, and never on a global, reserved (Super Admin) or shared
   * (Employee / Manager) role.
   */
  private checkAdminFlag(data: any, user: any, role: { name?: any; companyId?: any }) {
    if (data?.isAdmin === undefined) return;
    if (typeof data.isAdmin !== 'boolean') throw new BadRequestException('isAdmin must be true or false.');
    if (!isPlatformAdmin(user) && !isCompanyAdmin(user)) {
      throw new ForbiddenException('Only a company admin can make a role an admin role.');
    }
    if (data.isAdmin && !canFlagAdmin(role)) {
      throw new BadRequestException(
        'This role cannot be an admin role (global, Super Admin, Employee and Manager roles are excluded).',
      );
    }
  }

  /** A company admin works only on their own company's roles; global roles are read-only to them. */
  private async ownRole(id: string, user: any, forWrite: boolean) {
    const role = await this.accessControlService.findOneRole(id);
    if (isPlatformAdmin(user)) return role;
    const mine = role.company?.id && role.company.id === companyIdOf(user);
    if (!mine && (forWrite || role.company?.id)) {
      throw new ForbiddenException('That role belongs to another company.');
    }
    return role;
  }

  private checkName(name: any, user: any) {
    if (name !== undefined && isReservedRoleName(name) && !isPlatformAdmin(user)) {
      throw new BadRequestException(`"${String(name).trim()}" is a reserved role name.`);
    }
  }

  @Get('roles')
  @CheckAbilities({ action: Action.Read, subject: 'access-control' })
  async findAllRoles(@Query('companyId') companyId: string, @Request() req: any) {
    const user = req.user;
    const finalCompanyId = isPlatformAdmin(user) ? companyId : companyIdOf(user);
    if (!finalCompanyId && !isPlatformAdmin(user)) return [];
    return this.accessControlService.findAllRoles(finalCompanyId || undefined);
  }

  @Get('roles/:id')
  @CheckAbilities({ action: Action.Read, subject: 'access-control' })
  async findOneRole(@Param('id') id: string, @Request() req: any) {
    return this.ownRole(id, req.user, false);
  }

  @Post('roles')
  @CheckAbilities({ action: Action.Manage, subject: 'access-control' })
  async createRole(@Body() data: any, @Request() req: any) {
    const user = req.user;
    this.checkName(data?.name, user);
    if (!String(data?.name || '').trim()) throw new BadRequestException('Role name is required.');
    const companyId = isPlatformAdmin(user) ? data?.companyId : companyIdOf(user);
    if (!companyId && !isPlatformAdmin(user)) {
      throw new ForbiddenException('This account is not attached to a company.');
    }
    this.checkAdminFlag(data, user, { name: data?.name, companyId });
    const role = await this.accessControlService.createRole({ ...data, companyId });
    this.audit(req, 'ROLE_CREATED', {
      roleId: role.id, name: role.name, isAdmin: !!role.isAdmin,
      permissionIds: data?.permissionIds || [], companyId: companyId || null,
    });
    return role;
  }

  @Put('roles/:id')
  @CheckAbilities({ action: Action.Manage, subject: 'access-control' })
  async updateRole(@Param('id') id: string, @Body() data: any, @Request() req: any) {
    const before = await this.ownRole(id, req.user, true);
    this.checkName(data?.name, req.user);
    // Judge the tick on the name the role will have after this change.
    this.checkAdminFlag(data, req.user, {
      name: data?.name !== undefined ? data.name : before.name,
      companyId: before.company?.id || null,
    });
    if (data?.isAdmin === undefined && before.isAdmin && data?.name !== undefined && !canFlagAdmin({ name: data.name, companyId: before.company?.id })) {
      throw new BadRequestException('Untick "Admin role" before giving this role that name.');
    }
    // A role cannot be moved to another company.
    const { company, companyId, ...rest } = data || {};
    const saved = await this.accessControlService.updateRole(id, rest);
    this.audit(req, 'ROLE_UPDATED', {
      roleId: id,
      name: saved.name,
      previousName: before.name,
      isAdmin: !!saved.isAdmin,
      wasAdmin: !!before.isAdmin,
      permissionIds: data?.permissionIds,
      companyId: before.company?.id || null,
    });
    return saved;
  }

  @Get('permissions')
  @CheckAbilities({ action: Action.Read, subject: 'access-control' })
  async findAllPermissions() {
    return this.accessControlService.findAllPermissions();
  }

  // Permissions are shared by every company: only the platform may add them.
  @Post('permissions')
  @CheckAbilities({ action: Action.Manage, subject: 'access-control' })
  async createPermission(@Body() data: any, @Request() req: any) {
    if (!isPlatformAdmin(req.user)) throw new ForbiddenException('Platform admin access required.');
    const permission: any = await this.accessControlService.createPermission(data);
    this.audit(req, 'PERMISSION_CREATED', { permissionId: permission?.id, action: data?.action, resource: data?.resource, companyId: null });
    return permission;
  }

  @Post('seed')
  @CheckAbilities({ action: Action.Manage, subject: 'access-control' })
  async seed(@Request() req: any) {
    if (!isPlatformAdmin(req.user)) throw new ForbiddenException('Platform admin access required.');
    return this.accessControlService.seedDefaultPermissions();
  }

  @Delete('roles/:id')
  @CheckAbilities({ action: Action.Manage, subject: 'access-control' })
  async deleteRole(@Param('id') id: string, @Request() req: any) {
    const role = await this.ownRole(id, req.user, true);
    const removed = await this.accessControlService.deleteRole(id);
    this.audit(req, 'ROLE_DELETED', { roleId: id, name: role.name, companyId: role.company?.id || null });
    return removed;
  }
}
