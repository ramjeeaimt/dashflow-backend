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
import { isPlatformAdmin, isReservedRoleName, companyIdOf } from '../../common/platform';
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
  constructor(private readonly accessControlService: AccessControlService) { }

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
    return this.accessControlService.createRole({ ...data, companyId });
  }

  @Put('roles/:id')
  @CheckAbilities({ action: Action.Manage, subject: 'access-control' })
  async updateRole(@Param('id') id: string, @Body() data: any, @Request() req: any) {
    await this.ownRole(id, req.user, true);
    this.checkName(data?.name, req.user);
    // A role cannot be moved to another company.
    const { company, companyId, ...rest } = data || {};
    return this.accessControlService.updateRole(id, rest);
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
    return this.accessControlService.createPermission(data);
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
    await this.ownRole(id, req.user, true);
    return this.accessControlService.deleteRole(id);
  }
}
