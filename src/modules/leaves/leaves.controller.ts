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
  ParseUUIDPipe,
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
    return this.hr.managesRecords(user, 'leave');
  }

  /** Leave admins may act on anyone; everyone else only on their own leave. */
  private async assertOwnOrHr(user: any, leaveEmployeeId: string) {
    return this.hr.editableEmployee(user, leaveEmployeeId, 'leave');
  }

  @Post()
  async create(@Request() req: any, @Body() createLeaveDto: CreateLeaveDto) {
    createLeaveDto.employeeId = (await this.assertOwnOrHr(req.user, createLeaveDto.employeeId)).id;
    return this.leavesService.create(createLeaveDto);
  }

  @Get()
  async findAll(@Query() query: any, @Request() req: any) {
    const { status, startDate, endDate, employeeId } = query;
    const scope = await this.hr.recordScope(req.user, 'leave', query.companyId);
    const filters: any = { status, startDate, endDate, ...scope };
    if (employeeId) {
      // An admin account may have no employee record, so nothing to show yet
      if (employeeId === req.user.id && !(await this.hr.findEmployee(employeeId, scope.companyId))) return [];
      filters.employeeIds = [(await this.hr.viewableEmployee(req.user, employeeId, 'leave')).id];
    }
    const leaves = await this.leavesService.findAll(filters);
    return scope.employeeIds ? leaves.map((l) => this.hr.briefRecord(l)) : leaves;
  }

  @Get(':id')
  async findOne(@Param('id', ParseUUIDPipe) id: string, @Request() req: any) {
    const leave = await this.leavesService.findOne(id);
    await this.hr.viewableEmployee(req.user, leave.employeeId, 'leave');
    const scope = await this.hr.recordScope(req.user, 'leave');
    return scope.employeeIds ? this.hr.briefRecord(leave) : leave;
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
    return this.leavesService.delete(id, req.user?.id);
  }
}
