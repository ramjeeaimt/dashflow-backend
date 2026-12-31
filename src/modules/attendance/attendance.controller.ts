import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Query,
  UseGuards,
  Patch,
  Request,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { isUUID } from 'class-validator';
import { HrContext } from '../hr/hr.common';
import { AttendanceService } from './attendance.service';
import {
  CheckInDto,
  CheckOutDto,
  CreateAttendanceDto,
  BulkCheckInDto,
  StepOutDto,
  StepInDto,
} from './dto/attendance.dto';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Action } from '../access-control/ability.factory';
import { CheckAbilities } from '../access-control/abilities.decorator';
import { AbilitiesGuard } from '../access-control/abilities.guard';

@Controller('attendance')
@UseGuards(JwtAuthGuard, AbilitiesGuard)
export class AttendanceController {
  constructor(
    private readonly attendanceService: AttendanceService,
    private readonly hr: HrContext,
  ) { }

  /** Bulk edits, corrections and waivers are for people who manage attendance. */
  private assertManager(user: any) {
    if (!this.hr.managesRecords(user, 'attendance')) {
      throw new ForbiddenException('Only HR or a manager can change attendance records');
    }
  }

  private async record(id: string) {
    const record = isUUID(id) ? await this.attendanceService.findOne(id) : null;
    if (!record) throw new NotFoundException('Attendance record not found');
    return record;
  }

  /** Your own record, or anyone's in the company if you manage attendance. */
  private async assertMayEditRecord(user: any, id: string) {
    await this.hr.editableEmployee(user, (await this.record(id)).employeeId, 'attendance');
  }

  private actor(req: any) {
    const u = req.user;
    return u ? `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.email : 'Admin';
  }

  @Post('check-in')
  @CheckAbilities({ action: Action.Create, subject: 'attendance' })
  async checkIn(@Body() checkInDto: CheckInDto, @Request() req: any) {
    const employee = await this.hr.editableEmployee(req.user, checkInDto.employeeId, 'attendance');
    checkInDto.employeeId = employee.id;
    // Punching for yourself is geofenced; a manager recording someone else's check-in is not.
    return this.attendanceService.checkIn(checkInDto, { enforceGeofence: employee.userId === req.user?.id });
  }

  @Post('bulk-check-in')
  @CheckAbilities({ action: Action.Create, subject: 'attendance' })
  async bulkCheckIn(@Body() bulkCheckInDto: BulkCheckInDto, @Request() req: any) {
    this.assertManager(req.user);
    const employeeIds: string[] = [];
    for (const id of bulkCheckInDto.employeeIds) {
      employeeIds.push((await this.hr.editableEmployee(req.user, id, 'attendance')).id);
    }
    return this.attendanceService.bulkCheckIn(
      employeeIds,
      bulkCheckInDto.notes,
    );
  }

  @Post('check-out')
  @CheckAbilities({ action: Action.Update, subject: 'attendance' })
  async checkOut(@Body() checkOutDto: CheckOutDto, @Request() req: any) {
    await this.assertMayEditRecord(req.user, checkOutDto.attendanceId);
    return this.attendanceService.checkOut(checkOutDto);
  }

  // Employee steps out mid-day ("Going Out"): reason + optional GPS.
  @Post('step-out')
  @CheckAbilities({ action: Action.Update, subject: 'attendance' })
  async stepOut(@Body() dto: StepOutDto, @Request() req: any) {
    await this.assertMayEditRecord(req.user, dto.attendanceId);
    return this.attendanceService.stepOut(dto);
  }

  // Employee returns ("I'm Back"): closes the open outing.
  @Post('step-in')
  @CheckAbilities({ action: Action.Update, subject: 'attendance' })
  async stepIn(@Body() dto: StepInDto, @Request() req: any) {
    await this.assertMayEditRecord(req.user, dto.attendanceId);
    return this.attendanceService.stepIn(dto);
  }

  @Get(':id/outings')
  @CheckAbilities({ action: Action.Read, subject: 'attendance' })
  async getOutings(@Param('id') id: string, @Request() req: any) {
    await this.hr.viewableEmployee(req.user, (await this.record(id)).employeeId, 'attendance');
    return this.attendanceService.getOutings(id);
  }

  @Post()
  @CheckAbilities({ action: Action.Create, subject: 'attendance' })
  async create(@Body() createAttendanceDto: CreateAttendanceDto, @Request() req: any) {
    this.assertManager(req.user);
    createAttendanceDto.employeeId = (await this.hr.editableEmployee(req.user, createAttendanceDto.employeeId, 'attendance')).id;
    return this.attendanceService.create(createAttendanceDto);
  }

  @Get()
  @CheckAbilities({ action: Action.Read, subject: 'attendance' })
  async findAll(@Query() query: any, @Request() req: any) {
    const { startDate, endDate, status } = query;
    const scope = await this.hr.recordScope(req.user, 'attendance', query.companyId);
    const filters: any = { startDate, endDate, status, ...scope };
    const wanted = query.employeeId || query.userId;
    if (wanted) {
      // An admin account may have no employee record, so nothing to show yet
      if (wanted === req.user.id && !(await this.hr.findEmployee(wanted, scope.companyId))) return [];
      filters.employeeIds = [(await this.hr.viewableEmployee(req.user, wanted, 'attendance')).id];
    }
    const records = await this.attendanceService.findAll(filters);
    return scope.employeeIds ? records.map((r) => this.hr.briefRecord(r)) : records;
  }

  @Get('today/:employeeId')
  @CheckAbilities({ action: Action.Read, subject: 'attendance' })
  async getTodayAttendance(@Param('employeeId') employeeId: string, @Request() req: any) {
    if (employeeId === req.user.id && !(await this.hr.me(req.user))) return null;
    const employee = await this.hr.viewableEmployee(req.user, employeeId, 'attendance');
    return this.attendanceService.getTodayAttendance(employee.id);
  }

  @Get('analytics')
  @CheckAbilities({ action: Action.Read, subject: 'attendance' })
  async getAnalytics(@Query() query: any, @Request() req: any) {
    const { startDate, endDate, departmentId } = query;
    const scope = await this.hr.recordScope(req.user, 'attendance', query.companyId);
    return this.attendanceService.getAnalytics({ startDate, endDate, departmentId, ...scope });
  }

  // Gap-free day-by-day timeline (weekends, leave and WFH included) for one
  // employee. Must stay above the `:id` route so it isn't swallowed by it.
  @Get('timeline/:employeeId')
  @CheckAbilities({ action: Action.Read, subject: 'attendance' })
  async getEmployeeTimeline(
    @Param('employeeId') employeeId: string,
    @Query() query: any,
    @Request() req: any,
  ) {
    const employee = await this.hr.viewableEmployee(req.user, employeeId, 'attendance');
    return this.attendanceService.getEmployeeTimeline({
      employeeId: employee.id,
      startDate: query.startDate,
      endDate: query.endDate,
    });
  }

  //by id
  @Get(':id')
  @CheckAbilities({ action: Action.Read, subject: 'attendance' })
  async findOne(@Param('id') id: string, @Request() req: any) {
    const record = await this.record(id);
    await this.hr.viewableEmployee(req.user, record.employeeId, 'attendance');
    const scope = await this.hr.recordScope(req.user, 'attendance');
    return scope.employeeIds ? this.hr.briefRecord(record) : record;
  }

  @Patch(':id/waive-late')
  @CheckAbilities({ action: Action.Update, subject: 'attendance' })
  async toggleWaiveLate(
    @Param('id') id: string,
    @Body() body: { waived: boolean; reason?: string },
    @Request() req: any,
  ) {
    this.assertManager(req.user);
    await this.assertMayEditRecord(req.user, id);
    const adminName = this.actor(req);
    return this.attendanceService.toggleLateDeductionWaived(id, body.waived, adminName, body.reason, req.user?.id);
  }

  @Post('waive-late-by-date')
  @CheckAbilities({ action: Action.Update, subject: 'attendance' })
  async waiveLateByDate(
    @Body() body: { employeeId: string; date: string; waived: boolean; reason?: string },
    @Request() req: any,
  ) {
    this.assertManager(req.user);
    const employee = await this.hr.editableEmployee(req.user, body.employeeId, 'attendance');
    const adminName = this.actor(req);
    return this.attendanceService.waiveLateByDate(
      employee.id,
      body.date,
      body.waived,
      adminName,
      body.reason,
      req.user?.id,
    );
  }

  @Post('admin/save-day')
  @CheckAbilities({ action: Action.Update, subject: 'attendance' })
  async adminSaveDay(
    @Body()
    body: {
      employeeId: string;
      date: string;
      status?: string;
      checkInTime?: string | null;
      checkOutTime?: string | null;
      notes?: string;
      lateDeductionWaived?: boolean;
      deleteRecord?: boolean;
    },
    @Request() req: any,
  ) {
    this.assertManager(req.user);
    const employee = await this.hr.editableEmployee(req.user, body.employeeId, 'attendance');
    return this.attendanceService.adminSaveDay({ ...body, employeeId: employee.id }, this.actor(req), req.user?.id);
  }

  @Patch(':id')
  @CheckAbilities({ action: Action.Update, subject: 'attendance' })
  async update(@Param('id') id: string, @Body() data: any, @Request() req: any) {
    this.assertManager(req.user);
    await this.assertMayEditRecord(req.user, id);
    return this.attendanceService.update(id, data, req.user?.id);
  }

  @Post('revoke/:employeeId')
  @CheckAbilities({ action: Action.Delete, subject: 'attendance' })
  async revoke(@Param('employeeId') employeeId: string, @Request() req: any) {
    this.assertManager(req.user);
    const employee = await this.hr.editableEmployee(req.user, employeeId, 'attendance');
    return this.attendanceService.revoke(employee.id, req.user?.id);
  }
}
