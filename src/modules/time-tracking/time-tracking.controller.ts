import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Put,
  Delete,
  Query,
  Request,
  UseGuards,
  ForbiddenException,
} from '@nestjs/common';
import { TimeTrackingService } from './time-tracking.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AbilitiesGuard } from '../access-control/abilities.guard';
import { CheckAbilities } from '../access-control/abilities.decorator';
import { Action, AbilityFactory } from '../access-control/ability.factory';
import { companyIdOf, isCompanyAdmin, isPlatformAdmin, rolesInCompany } from '../../common/platform';
import { TimeScope } from './time-tracking.service';

/** Resolve the caller's active company for company-wide (no employeeId) reads. */
function companyOf(req: any): string | undefined {
  return req?.user?.company?.id;
}

@Controller('time-tracking')
@UseGuards(JwtAuthGuard, AbilitiesGuard)
export class TimeTrackingController {
  constructor(
    private readonly timeTrackingService: TimeTrackingService,
    private readonly abilities: AbilityFactory,
  ) {}

  private async scope(req: any): Promise<TimeScope> {
    const user = req.user;
    const platform = isPlatformAdmin(user);
    const companyId = platform ? null : companyIdOf(user) || '';
    let privileged = platform || isCompanyAdmin(user);
    if (!privileged) {
      try {
        privileged = this.abilities.createForUser(user).can(Action.Update, 'employee');
      } catch {
        privileged = false;
      }
    }
    return {
      companyId,
      privileged,
      selfEmployeeId: await this.timeTrackingService.selfEmployeeId(user?.id, companyId),
    };
  }

  /** Managers, HR and leadership (roles in the active company) may see the board. */
  private canSeeTeam(user: any): boolean {
    const names: string[] = rolesInCompany(user).map((r: any) => String(r?.name || '').toUpperCase());
    return names.some((n) => ['MANAGER', 'HR', 'HR MANAGER', 'CEO', 'CFO', 'CTO', 'FOUNDER', 'OWNER'].includes(n));
  }

  /** One person's time: theirs, or anyone in the company for HR/admins. */
  private async pick(employeeId: string | undefined, scope: TimeScope): Promise<{ employeeId?: string; companyId?: string }> {
    if (employeeId) {
      await this.timeTrackingService.assertEmployee(employeeId, scope);
      return { employeeId };
    }
    if (scope.privileged) return { companyId: scope.companyId ?? undefined };
    if (!scope.selfEmployeeId) throw new ForbiddenException('No employee record for this account.');
    return { employeeId: scope.selfEmployeeId };
  }

  @Post('start')
  @CheckAbilities({ action: Action.Create, subject: 'time_entry' })
  async start(@Body() data: any, @Request() req: any) {
    const scope = await this.scope(req);
    const employeeId = data?.employeeId || scope.selfEmployeeId;
    await this.timeTrackingService.assertEmployee(employeeId, scope);
    return this.timeTrackingService.startTimer({ ...data, employeeId });
  }

  @Put('stop/:id')
  @CheckAbilities({ action: Action.Update, subject: 'time_entry' })
  async stop(@Param('id') id: string, @Body('description') description: string, @Request() req: any) {
    await this.timeTrackingService.ownEntry(id, await this.scope(req));
    return this.timeTrackingService.stopTimer(id, description);
  }

  // Static routes must precede the `:id` routes below.
  @Get('active/:employeeId')
  @CheckAbilities({ action: Action.Read, subject: 'time_entry' })
  async active(@Param('employeeId') employeeId: string, @Request() req: any) {
    await this.timeTrackingService.assertEmployee(employeeId, await this.scope(req));
    return this.timeTrackingService.getActive(employeeId);
  }

  @Get('summary')
  @CheckAbilities({ action: Action.Read, subject: 'time_entry' })
  async summary(@Query('employeeId') employeeId: string, @Request() req: any) {
    const scope = await this.scope(req);
    const who = await this.pick(employeeId || undefined, scope);
    return this.timeTrackingService.summary({
      employeeId: who.employeeId,
      companyId: who.employeeId ? undefined : who.companyId || companyOf(req),
    });
  }

  @Get('team-summary')
  @CheckAbilities({ action: Action.Read, subject: 'time_entry' })
  async teamSummary(@Query('companyId') companyId: string, @Request() req: any) {
    // The live "who is working" board is for managers, HR and admins only.
    const scope = await this.scope(req);
    if (!scope.privileged && !this.canSeeTeam(req.user)) {
      throw new ForbiddenException('Only managers and HR can see the team board.');
    }
    // Only a platform admin may look at another company.
    const own = companyOf(req) || '';
    return this.timeTrackingService.teamSummary(isPlatformAdmin(req.user) ? companyId || own : own);
  }

  @Get()
  @CheckAbilities({ action: Action.Read, subject: 'time_entry' })
  async findAll(
    @Query('employeeId') employeeId: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @Request() req: any,
  ) {
    const scope = await this.scope(req);
    const who = await this.pick(employeeId || undefined, scope);
    return this.timeTrackingService.findAll({
      employeeId: who.employeeId,
      companyId: who.employeeId ? undefined : who.companyId || companyOf(req),
      from: from || undefined,
      to: to || undefined,
    });
  }

  @Put(':id')
  @CheckAbilities({ action: Action.Update, subject: 'time_entry' })
  async update(@Param('id') id: string, @Body() data: any, @Request() req: any) {
    const scope = await this.scope(req);
    await this.timeTrackingService.ownEntry(id, scope);
    // Moving an entry to another person is not an edit.
    const { employeeId: _moved, id: _id, ...rest } = data || {};
    return this.timeTrackingService.update(id, rest);
  }

  @Delete(':id')
  @CheckAbilities({ action: Action.Delete, subject: 'time_entry' })
  async remove(@Param('id') id: string, @Request() req: any) {
    await this.timeTrackingService.ownEntry(id, await this.scope(req));
    return this.timeTrackingService.remove(id);
  }
}
