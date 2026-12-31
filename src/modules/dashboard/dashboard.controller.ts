import { BadRequestException, Controller, Get, Query, UseGuards, Request } from '@nestjs/common';
import { companyIdOf, isPlatformAdmin } from '../../common/platform';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { HrContext } from '../hr/hr.common';
import { DashboardService } from './dashboard.service';
import { AbilitiesGuard } from '../access-control/abilities.guard';
import { CheckAbilities } from '../access-control/abilities.decorator';
import { Action } from '../access-control/ability.factory';

@Controller('dashboard')
@UseGuards(JwtAuthGuard)
export class DashboardController {
  constructor(
    private readonly dashboardService: DashboardService,
    private readonly hr: HrContext,
  ) {}

  /**
   * The caller's own company; only a platform admin may pick another with
   * ?companyId. No company means no data (an undefined id would match every
   * company's tasks).
   */
  private companyFor(user: any, asked?: string): string {
    const own = companyIdOf(user);
    const companyId = isPlatformAdmin(user) ? asked || own : own;
    if (!companyId) throw new BadRequestException('Select a workspace.');
    return companyId;
  }

  @Get('metrics')
  async getMetrics(@Query('companyId') companyId: string, @Query('userId') userId?: string, @Request() req?: any) {
    const user = req?.user;
    const finalCompanyId = this.companyFor(user, companyId);
    // Only people who see all attendance may ask for someone else's status
    if (userId && !this.hr.managesRecords(user, 'attendance')) userId = user.id;
    return this.dashboardService.getMetrics(finalCompanyId, userId);
  }

  @Get('charts')
  async getCharts(@Query('companyId') companyId: string, @Request() req?: any) {
    const user = req?.user;
    const finalCompanyId = this.companyFor(user, companyId);
    return this.dashboardService.getChartData(finalCompanyId);
  }

  @Get('feed')
  async getFeed(@Query('companyId') companyId: string, @Query('userId') userId?: string, @Request() req?: any) {
    const user = req?.user;
    const finalCompanyId = this.companyFor(user, companyId);
    const { employeeIds } = await this.hr.recordScope(user, 'leave', finalCompanyId);
    // People who cannot see everyone's records get only their own items.
    if (userId && employeeIds) userId = user.id;
    return this.dashboardService.getFeedData(finalCompanyId, userId, employeeIds && { employeeIds, userId: user.id });
  }

  // Company payroll, expense and profit totals: finance people only. Every
  // user can `read payroll` (their own slips), so this checks `read expense`,
  // the same rule the website uses to show the finance card.
  @Get('financials')
  @UseGuards(AbilitiesGuard)
  @CheckAbilities({ action: Action.Read, subject: 'expense' })
  async getFinancials(@Query('companyId') companyId: string, @Request() req?: any) {
    const user = req?.user;
    const finalCompanyId = this.companyFor(user, companyId);
    return this.dashboardService.getFinancials(finalCompanyId);
  }
}
