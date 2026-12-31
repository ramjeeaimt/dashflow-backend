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
import { isCompanyAdmin } from '../../common/platform';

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

  /**
   * Nobody decides their own leave. The company admin (and the platform team) are
   * exempt so a one-person company is not stuck, same as the HR approvals inbox.
   */
  private assertNotOwnDecision(user: any, leave: any) {
    if (leave?.employee?.userId && leave.employee.userId === user?.id && !isCompanyAdmin(user) && !this.hr.isSuperAdmin(user)) {
      throw new ForbiddenException('You cannot approve or reject your own leave. Your manager or another HR person must decide it.');
    }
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
    this.assertNotOwnDecision(req.user, leave);
    // The reviewer always comes from the login, never from the browser
    updateLeaveStatusDto.reviewedByName = this.hr.actorName(req.user) || req.user?.email;
    updateLeaveStatusDto.reviewedBy = req.user.id;
    return this.leavesService.updateStatus(id, updateLeaveStatusDto);
  }

  @Patch(':id')
  async update(@Request() req: any, @Param('id') id: string, @Body() updateLeaveDto: any) {
    const leave = await this.leavesService.findOne(id);
    await this.assertOwnOrHr(req.user, leave.employeeId);
    const body = updateLeaveDto || {};
    const isAdmin = this.isLeaveAdmin(req.user);
    if (!isAdmin) {
      if (String(leave.status).toUpperCase() !== 'PENDING') {
        throw new BadRequestException('Only a pending leave can be changed');
      }
      if (body.status !== undefined && String(body.status).toUpperCase() !== 'PENDING') {
        throw new ForbiddenException('Only HR can approve or reject leave');
      }
    } else {
      this.hr.assertSameCompany(req.user, leave.employee?.companyId);
    }
    // Only the request's own fields are edited here. Status, employee and review
    // fields are never taken from this body.
    const { reason, startDate, endDate, type, leaveType, leaveTypeId, halfDay, adminComment, deductDays } = body;
    const edit: any = Object.fromEntries(
      Object.entries(
        isAdmin
          ? { reason, startDate, endDate, type, leaveType, leaveTypeId, halfDay, adminComment, deductDays }
          : { reason, startDate, endDate, type, leaveType, leaveTypeId, halfDay },
      ).filter(([, v]) => v !== undefined),
    );

    // A status change (the website's edit modal and older app screens send one here)
    // goes through the real approval flow: attendance rows, notifications, reviewer.
    const nextStatus = body.status !== undefined ? String(body.status).toUpperCase() : undefined;
    const statusChanges = isAdmin && nextStatus !== undefined && nextStatus !== String(leave.status).toUpperCase();
    if (statusChanges && !['PENDING', 'APPROVED', 'REJECTED'].includes(nextStatus)) {
      throw new BadRequestException('Status must be PENDING, APPROVED or REJECTED');
    }
    if (statusChanges) this.assertNotOwnDecision(req.user, leave);

    let updated = Object.keys(edit).length ? await this.leavesService.update(id, edit, { byHr: isAdmin }) : leave;
    if (statusChanges) {
      updated = await this.leavesService.updateStatus(id, {
        status: nextStatus,
        adminComment: adminComment !== undefined ? adminComment : undefined,
        reviewedBy: req.user.id,
        reviewedByName: this.hr.actorName(req.user) || req.user?.email,
        deductDays: deductDays !== undefined ? deductDays : undefined,
      });
    }
    return updated;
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
