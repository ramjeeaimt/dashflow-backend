import { Controller, Get, Query, UseGuards, Request } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { HrContext } from '../hr/hr.common';
import { DashboardService } from './dashboard.service';

@Controller('dashboard')
@UseGuards(JwtAuthGuard)
export class DashboardController {
  constructor(
    private readonly dashboardService: DashboardService,
    private readonly hr: HrContext,
  ) {}

  @Get('metrics')
  async getMetrics(@Query('companyId') companyId: string, @Query('userId') userId?: string, @Request() req?: any) {
    const user = req?.user;
    const isSuperAdmin = user && ['admin@difmo.com', 'info@difmo.com', 'hello@system.com'].includes(user.email);
    const finalCompanyId = (!isSuperAdmin && user?.company?.id) ? user.company.id : companyId;
    // Only people who see all attendance may ask for someone else's status
    if (userId && !this.hr.managesRecords(user, 'attendance')) userId = user.id;
    return this.dashboardService.getMetrics(finalCompanyId, userId);
  }

  @Get('charts')
  async getCharts(@Query('companyId') companyId: string, @Request() req?: any) {
    const user = req?.user;
    const isSuperAdmin = user && ['admin@difmo.com', 'info@difmo.com', 'hello@system.com'].includes(user.email);
    const finalCompanyId = (!isSuperAdmin && user?.company?.id) ? user.company.id : companyId;
    return this.dashboardService.getChartData(finalCompanyId);
  }

  @Get('feed')
  async getFeed(@Query('companyId') companyId: string, @Query('userId') userId?: string, @Request() req?: any) {
    const user = req?.user;
    const isSuperAdmin = user && ['admin@difmo.com', 'info@difmo.com', 'hello@system.com'].includes(user.email);
    const finalCompanyId = (!isSuperAdmin && user?.company?.id) ? user.company.id : companyId;
    if (!finalCompanyId) return this.dashboardService.getFeedData(finalCompanyId, userId);
    const { employeeIds } = await this.hr.recordScope(user, 'leave', finalCompanyId);
    if (userId && employeeIds) userId = user.id;
    return this.dashboardService.getFeedData(finalCompanyId, userId, employeeIds && { employeeIds, userId: user.id });
  }

  @Get('financials')
  async getFinancials(@Query('companyId') companyId: string, @Request() req?: any) {
    const user = req?.user;
    const isSuperAdmin = user && ['admin@difmo.com', 'info@difmo.com', 'hello@system.com'].includes(user.email);
    const finalCompanyId = (!isSuperAdmin && user?.company?.id) ? user.company.id : companyId;
    return this.dashboardService.getFinancials(finalCompanyId);
  }
}
