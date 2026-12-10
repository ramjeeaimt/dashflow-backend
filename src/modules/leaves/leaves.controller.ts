import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Delete,
  Param,
  Query,
  UseGuards,
  Request,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { LeavesService } from './leaves.service';
import { CreateLeaveDto, UpdateLeaveStatusDto } from './dto/create-leave.dto';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { HrContext } from '../hr/hr.common';

@Controller('leaves')
@UseGuards(JwtAuthGuard)
export class LeavesController {
  constructor(
    private readonly leavesService: LeavesService,
    private readonly hr: HrContext,
  ) {}

  /** HR, or anyone allowed to manage leave. */
  private isLeaveAdmin(user: any) {
    return this.hr.isHr(user) || this.hr.can(user, 'update', 'leave');
  }

  /** Leave admins may act on anyone; everyone else only on their own leave. */
  private async assertOwnOrHr(user: any, leaveEmployeeId: string) {
    if (this.isLeaveAdmin(user)) return;
    const me = await this.hr.me(user);
    if (!me || (me.id !== leaveEmployeeId && me.userId !== leaveEmployeeId)) {
      throw new ForbiddenException('You can only manage your own leave');
    }
  }

  @Post()
  async create(@Request() req: any, @Body() createLeaveDto: CreateLeaveDto) {
    await this.assertOwnOrHr(req.user, createLeaveDto.employeeId);
    return this.leavesService.create(createLeaveDto);
  }

  @Get()
  findAll(@Query() query: any, @Request() req: any) {
    const user = req.user;
    const isSuperAdmin = ['admin@difmo.com', 'info@difmo.com', 'hello@system.com'].includes(user.email);
    if (!isSuperAdmin && user?.company?.id) {
      query.companyId = user.company.id;
    }
    return this.leavesService.findAll(query);
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.leavesService.findOne(id);
  }

  // Final decision: HR only. Reporting managers give their first-level
  // approval through /hr/approvals/leave/:id.
  @Patch(':id/status')
  async updateStatus(
    @Request() req: any,
    @Param('id') id: string,
    @Body() updateLeaveStatusDto: UpdateLeaveStatusDto,
  ) {
    if (!this.isLeaveAdmin(req.user)) {
      throw new ForbiddenException('Only HR can approve or reject leave');
    }
    const leave = await this.leavesService.findOne(id);
    this.hr.assertSameCompany(req.user, leave.employee?.companyId);
    if (!updateLeaveStatusDto.reviewedByName) {
      updateLeaveStatusDto.reviewedByName = this.hr.actorName(req.user);
      updateLeaveStatusDto.reviewedBy = req.user.id;
    }
    return this.leavesService.updateStatus(id, updateLeaveStatusDto);
  }

  @Patch(':id')
  async update(@Request() req: any, @Param('id') id: string, @Body() updateLeaveDto: any) {
    const leave = await this.leavesService.findOne(id);
    await this.assertOwnOrHr(req.user, leave.employeeId);
    if (!this.isLeaveAdmin(req.user)) {
      if (String(leave.status).toUpperCase() !== 'PENDING') {
        throw new BadRequestException('Only a pending leave can be changed');
      }
      // Employees may edit the request itself, never its decision
      const { reason, startDate, endDate, type } = updateLeaveDto || {};
      updateLeaveDto = Object.fromEntries(
        Object.entries({ reason, startDate, endDate, type }).filter(([, v]) => v !== undefined),
      );
    }
    return this.leavesService.update(id, updateLeaveDto);
  }

  @Delete(':id')
  async remove(@Request() req: any, @Param('id') id: string) {
    const leave = await this.leavesService.findOne(id);
    await this.assertOwnOrHr(req.user, leave.employeeId);
    if (!this.isLeaveAdmin(req.user) && String(leave.status).toUpperCase() !== 'PENDING') {
      throw new BadRequestException('Only a pending leave can be withdrawn');
    }
    return this.leavesService.delete(id);
  }
}
