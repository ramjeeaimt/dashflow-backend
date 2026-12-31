import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, LessThanOrEqual, MoreThanOrEqual, In } from 'typeorm';
import { Leave } from './leave.entity';
import { CreateLeaveDto, UpdateLeaveStatusDto } from './dto/create-leave.dto';
import { Employee } from '../employees/employee.entity';
import { Attendance } from '../attendance/attendance.entity';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { LeavePolicyService } from '../hr/leave-policy.service';
import { HrContext, countWorkingDays } from '../hr/hr.common';

/** Note markers on attendance rows written by an approved leave (so they can be undone). */
const AUTO_NEW_NOTE = 'Auto-generated from approved leave request';
const AUTO_MARK = 'Auto-approved leave';

@Injectable()
export class LeavesService {
  constructor(
    @InjectRepository(Leave)
    private leavesRepository: Repository<Leave>,

    @InjectRepository(Employee)
    private employeeRepository: Repository<Employee>,
    @InjectRepository(Attendance)
    private attendanceRepository: Repository<Attendance>,
    private readonly eventEmitter: EventEmitter2,
    private readonly leavePolicy: LeavePolicyService,
    private readonly hrContext: HrContext,
  ) { }

  // ✅ CREATE LEAVE
  async create(createLeaveDto: CreateLeaveDto): Promise<Leave> {
    console.log("Incoming employeeId:", createLeaveDto.employeeId);

    // 🔥 Map userId or employee.id → employee
    const employee = await this.employeeRepository.findOne({
      where: [
        { id: createLeaveDto.employeeId },
        { userId: createLeaveDto.employeeId }
      ],
      relations: ['user', 'company'],
    });

    if (!employee) {
      throw new NotFoundException("Employee not found");
    }

    // Validation: date check
    if (createLeaveDto.startDate > createLeaveDto.endDate) {
      throw new BadRequestException("Start date cannot be after end date");
    }

    // Conflict check (approved or pending leave, any letter case)
    await this.assertNoOverlap(
      employee.id,
      String(createLeaveDto.startDate).slice(0, 10),
      String(createLeaveDto.endDate).slice(0, 10),
    );

    // Leave policy: resolves the type, counts working days, checks the balance
    const prepared = await this.leavePolicy.prepareLeave(employee, createLeaveDto);
    const hrSettings = await this.hrContext.settings(employee.companyId);
    // A manager who has left (or was removed) can't give the first approval: go straight to HR.
    const manager = employee.reportingManagerId
      ? await this.employeeRepository.findOne({ where: { id: employee.reportingManagerId } })
      : null;
    const managerActive = Boolean(
      manager && !manager.isDeleted && ['active', ''].includes(String(manager.status || '').toLowerCase()),
    );
    const managerStep = Boolean(hrSettings.managerApprovalForLeaves && managerActive);

    // An employee can't set status or the HR comment on their own request
    const { status: _ignoredStatus, adminComment: _ignoredComment, ...requestFields } = createLeaveDto as any;
    const leave = this.leavesRepository.create({
      ...requestFields,
      type: prepared.type || createLeaveDto.type,
      leaveTypeId: prepared.leaveTypeId,
      days: prepared.days,
      halfDay: prepared.halfDay,
      managerStatus: managerStep ? 'pending' : null,
      managerEmployeeId: managerStep ? employee.reportingManagerId : null,
      status: 'PENDING', // always default
      employee: employee,
      employeeId: employee.id,
    } as Partial<Leave>);

    const savedLeave = await this.leavesRepository.save(leave);

    if (managerStep) {
      const empName = employee.user ? `${employee.user.firstName || ''} ${employee.user.lastName || ''}`.trim() : 'A team member';
      await this.hrContext.notifyManagerOf(
        employee,
        'Leave request from your team',
        `${empName} asked for ${prepared.days} day(s) of ${savedLeave.type} (${createLeaveDto.startDate} → ${createLeaveDto.endDate}). Open Approvals to decide.`,
        { type: 'LEAVE_MANAGER_PENDING', leaveId: savedLeave.id },
      );
    }

    try {
      const empFullName = employee.user 
        ? `${employee.user.firstName || ''} ${employee.user.lastName || ''}`.trim() || employee.user.firstName || 'An employee'
        : 'An employee';

      this.eventEmitter.emit('leave.requested', {
        leaveId: savedLeave.id,
        employeeId: employee.id,
        employeeName: empFullName,
        employeeUserId: employee.userId,
        employeeEmail: employee.user?.email,
        startDate: createLeaveDto.startDate,
        endDate: createLeaveDto.endDate,
        reason: createLeaveDto.reason,
        companyId: employee.companyId,
        companyName: employee.company?.name,
        companyEmail: employee.company?.email,
        attendanceAlertEmails: employee.company?.attendanceAlertEmails,
      });
    } catch (err) {
      console.error('[LeavesService] Failed to emit leave.requested event:', err.message);
    }

    return savedLeave;
  }

  //  GET ALL (FILTER SUPPORT)
  async findAll(filters?: any): Promise<Leave[]> {
    const query = this.leavesRepository
      .createQueryBuilder('leave')
      .leftJoinAndSelect('leave.employee', 'employee')
      .leftJoinAndSelect('employee.user', 'user')
      .orderBy('leave.createdAt', 'DESC');

    if (filters?.employeeIds) {
      if (!filters.employeeIds.length) return [];
      query.andWhere('leave.employeeId IN (:...employeeIds)', { employeeIds: filters.employeeIds });
    }

    if (filters?.employeeId) {
      query.andWhere(
        '(employee.userId = :empId OR leave.employeeId = :empId)',
        { empId: filters.employeeId },
      );
    }

    if (filters?.companyId) {
      query.andWhere('employee.companyId = :companyId', {
        companyId: filters.companyId,
      });
    }

    if (filters?.status) {
      query.andWhere('leave.status = :status', { status: filters.status });
    }

    if (filters?.startDate && filters?.endDate) {
      query.andWhere(
        '(leave.startDate <= :endDate AND leave.endDate >= :startDate)',
        { startDate: filters.startDate, endDate: filters.endDate }
      );
    }

    return query.getMany();
  }

  /**
   * Leaves overlapping a date window for one employee, keyed on the employee
   * primary key. `findAll` filters on `employee.userId`, which is the wrong key
   * when the caller already holds an employee id (admin profile screens).
   */
  async findForEmployeeInRange(
    employeeId: string,
    startDate: string,
    endDate: string,
  ): Promise<Leave[]> {
    return this.leavesRepository
      .createQueryBuilder('leave')
      .where('leave.employeeId = :employeeId', { employeeId })
      .andWhere('leave.startDate <= :endDate AND leave.endDate >= :startDate', {
        startDate,
        endDate,
      })
      .orderBy('leave.startDate', 'DESC')
      .getMany();
  }

  //  GET ONE
  async findOne(id: string): Promise<Leave> {
    const leave = await this.leavesRepository.findOne({
      where: { id },
      relations: ['employee', 'employee.user', 'employee.company'],
    });

    if (!leave) {
      throw new NotFoundException('Leave not found');
    }

    return leave;
  }

  //  UPDATE STATUS (APPROVE / REJECT)
  async updateStatus(id: string, dto: UpdateLeaveStatusDto): Promise<Leave> {
    const leave = await this.findOne(id);

    const current = String(leave.status || '').toUpperCase();
    const next = String(dto.status || '').toUpperCase();
    if (next === current) {
      throw new BadRequestException(`This leave is already ${current.toLowerCase()}`);
    }
    // Allowed: pending -> approved / rejected; approved -> rejected (HR cancels it, the
    // attendance days are given back); rejected -> approved (re-checked against the balance).
    // Nothing goes back to pending.
    if (next === 'PENDING') {
      throw new BadRequestException('A decided leave cannot go back to pending. Reject it, or remove it and add a new one.');
    }
    if (current === 'REJECTED' && next === 'APPROVED') {
      await this.leavePolicy.prepareLeave(leave.employee, {
        leaveTypeId: leave.leaveTypeId || undefined,
        type: leave.type,
        startDate: String(leave.startDate).slice(0, 10),
        endDate: String(leave.endDate).slice(0, 10),
        halfDay: Boolean(leave.halfDay),
      });
      await this.assertNoOverlap(leave.employeeId, String(leave.startDate).slice(0, 10), String(leave.endDate).slice(0, 10), leave.id);
    }

    leave.status = next;
    // HR decided before the reporting manager did
    if (leave.managerStatus === 'pending' && leave.status !== 'PENDING') {
      leave.managerStatus = 'skipped';
    }
    if (dto.adminComment !== undefined) {
      leave.adminComment = dto.adminComment;
    }
    if (dto.reviewedBy) {
      leave.reviewedBy = dto.reviewedBy;
    }
    if (dto.reviewedByName) {
      leave.reviewedByName = dto.reviewedByName;
    }
    if (dto.deductDays !== undefined) {
      leave.deductDays = dto.deductDays;
    } else if (leave.status === 'REJECTED') {
      // The 2-day penalty is for a refused request, not for HR cancelling an approved one
      leave.deductDays = current === 'APPROVED' ? 1 : 2;
    }

    const updatedLeave = await this.leavesRepository.save(leave);


    // Auto-generate Attendance records if leave is APPROVED; take them back when an approved leave is cancelled
    if (updatedLeave.status === 'APPROVED') {
      await this.writeLeaveAttendance(updatedLeave);
    } else if (current === 'APPROVED') {
      await this.clearLeaveAttendance(updatedLeave.employeeId, this.leaveWorkingDates(updatedLeave));
    }

    try {
      this.eventEmitter.emit('leave.status.updated', {
        leaveId: updatedLeave.id,
        employeeId: updatedLeave.employeeId,
        employeeUserId: updatedLeave.employee?.userId,
        employeeName: updatedLeave.employee?.user?.firstName || 'Employee',
        employeeEmail: updatedLeave.employee?.user?.email,
        status: updatedLeave.status,
        startDate: updatedLeave.startDate,
        endDate: updatedLeave.endDate,
        reason: updatedLeave.reason,
        adminComment: updatedLeave.adminComment,
        companyId: updatedLeave.employee?.companyId,
        companyName: updatedLeave.employee?.company?.name,
        actorUserId: dto.reviewedBy,
        companyEmail: updatedLeave.employee?.company?.email,
        attendanceAlertEmails: updatedLeave.employee?.company?.attendanceAlertEmails,
      });
    } catch (err) {
      console.error('[LeavesService] Failed to emit leave.status.updated event:', err.message);
    }

    return updatedLeave;
  }

  /**
   * Working dates (YYYY-MM-DD) a leave covers, by the same company calendar that
   * counts leave days (working week, Saturday rule, full-day holidays).
   */
  private leaveWorkingDates(leave: Leave): string[] {
    const company = leave.employee?.company as any;
    const first = String(leave.startDate).slice(0, 10);
    const last = String(leave.endDate).slice(0, 10);
    const dates: string[] = [];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(first) || !/^\d{4}-\d{2}-\d{2}$/.test(last)) return dates;
    const d = new Date(`${first}T00:00:00Z`);
    const end = new Date(`${last}T00:00:00Z`);
    while (d <= end) {
      const iso = d.toISOString().slice(0, 10);
      if (countWorkingDays(iso, iso, company) > 0) dates.push(iso);
      d.setUTCDate(d.getUTCDate() + 1);
    }
    return dates;
  }

  /**
   * Mark the leave's working days in attendance (what approval writes): 'leave', or
   * 'half-day' for a half-day leave. Days the person really worked (a check-in) are left alone.
   */
  private async writeLeaveAttendance(leave: Leave): Promise<void> {
    try {
      const datesToLog = this.leaveWorkingDates(leave);
      const status = leave.halfDay ? 'half-day' : 'leave';

      for (const dateStr of datesToLog) {
        const existing = await this.attendanceRepository.findOne({
          where: { employeeId: leave.employeeId, date: dateStr as any }
        });

        if (!existing) {
          const att = this.attendanceRepository.create({
            employeeId: leave.employeeId,
            date: dateStr as any,
            status,
            notes: AUTO_NEW_NOTE,
          });
          await this.attendanceRepository.save(att);
        } else if (!existing.checkInTime && existing.status !== status) {
          existing.status = status;
          existing.notes = existing.notes ? `${existing.notes} | ${AUTO_MARK}` : AUTO_MARK;
          await this.attendanceRepository.save(existing);
        }
      }
    } catch (err) {
      console.error('[LeavesService] Failed to auto-generate attendance for approved leave:', err);
    }
  }

  /**
   * Undo what writeLeaveAttendance wrote on `dates`: rows it created (no
   * check-in) are removed; rows it turned into "leave" get their note back and
   * go to present (there is a check-in) or absent. Real check-ins are kept, and
   * leave rows marked by hand are not touched.
   */
  private async clearLeaveAttendance(employeeId: string, dates: string[]): Promise<void> {
    const marker = AUTO_MARK;
    for (const dateStr of dates) {
      const row = await this.attendanceRepository.findOne({ where: { employeeId, date: dateStr as any } });
      if (!row || !['leave', 'half-day'].includes(row.status)) continue;
      const notes = String(row.notes || '');
      if (notes === AUTO_NEW_NOTE && !row.checkInTime) {
        await this.attendanceRepository.remove(row);
      } else if (notes === marker || notes.endsWith(` | ${marker}`)) {
        row.notes = notes === marker ? (null as any) : notes.slice(0, -(` | ${marker}`.length));
        row.status = row.checkInTime ? 'present' : 'absent';
        await this.attendanceRepository.save(row);
      }
    }
  }

  //  CHECK IF EMPLOYEE ON LEAVE
  /** A full-day approved leave on that date (a half-day leave still lets the person check in). */
  async isEmployeeOnLeave(employeeId: string, date: string): Promise<boolean> {
    const leaves = await this.leavesRepository.find({
      where: {
        employeeId,
        status: In(['APPROVED', 'approved']),
        startDate: LessThanOrEqual(date),
        endDate: MoreThanOrEqual(date),
      },
    });

    return leaves.some((l) => !l.halfDay);
  }
  /**
   * Edit a leave request's details. Status, employee and review fields are never
   * changed here (the controller sends status changes through `updateStatus`).
   * When dates, type or half-day change, the days are worked out again and the
   * balance, overlap and start <= end checks run again, as for a new request.
   */
  async update(id: string, updateLeaveDto: any, opts: { byHr?: boolean } = {}): Promise<Leave> {
    const leave = await this.findOne(id);
    const input = updateLeaveDto || {};
    // The website's edit modal sends `leaveType`; the API field is `type`.
    const typeInput = input.type ?? input.leaveType;

    const nextStart = input.startDate !== undefined ? String(input.startDate).slice(0, 10) : String(leave.startDate).slice(0, 10);
    const nextEnd = input.endDate !== undefined ? String(input.endDate).slice(0, 10) : String(leave.endDate).slice(0, 10);
    const nextHalfDay = input.halfDay !== undefined ? Boolean(input.halfDay) : Boolean(leave.halfDay);
    const datesChanged = nextStart !== String(leave.startDate).slice(0, 10) || nextEnd !== String(leave.endDate).slice(0, 10);
    const typeChanged =
      (input.leaveTypeId !== undefined && input.leaveTypeId !== leave.leaveTypeId) ||
      (typeInput !== undefined && String(typeInput).trim().toLowerCase() !== String(leave.type || '').trim().toLowerCase());
    const halfDayChanged = nextHalfDay !== Boolean(leave.halfDay);

    const wasApproved = String(leave.status).toUpperCase() === 'APPROVED';
    let oldDates: string[] = [];
    if (datesChanged || typeChanged || halfDayChanged) {
      if (wasApproved) {
        // HR may change an approved leave while the company allows it
        // (HR settings: allowEditApprovedLeave, on by default).
        const allowed = opts.byHr && (await this.hrContext.settings(leave.employee?.companyId || '')).allowEditApprovedLeave;
        if (!allowed) {
          throw new BadRequestException(
            opts.byHr
              ? 'Editing approved leave is turned off for this company. Remove it and add a new one, or turn it on in HR settings.'
              : 'This leave is already approved, so its dates or type cannot be changed. Ask HR to change it.',
          );
        }
        oldDates = this.leaveWorkingDates(leave);
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(nextStart) || !/^\d{4}-\d{2}-\d{2}$/.test(nextEnd)) {
        throw new BadRequestException('Dates must be in YYYY-MM-DD form');
      }
      if (nextStart > nextEnd) {
        throw new BadRequestException('Start date cannot be after end date');
      }
      await this.assertNoOverlap(leave.employeeId, nextStart, nextEnd, leave.id);

      const employee = leave.employee || (await this.employeeRepository.findOne({
        where: { id: leave.employeeId },
        relations: ['user', 'company'],
      }));
      if (!employee) throw new NotFoundException('Employee not found');

      // A changed name alone picks the type by name; otherwise keep the stored type id.
      const leaveTypeId = input.leaveTypeId !== undefined
        ? input.leaveTypeId
        : (typeInput !== undefined && typeChanged ? undefined : leave.leaveTypeId);
      const prepared = await this.leavePolicy.prepareLeave(employee, {
        leaveTypeId: leaveTypeId || undefined,
        type: typeInput !== undefined ? typeInput : leave.type,
        startDate: nextStart,
        endDate: nextEnd,
        halfDay: nextHalfDay,
      }, leave);

      leave.startDate = nextStart;
      leave.endDate = nextEnd;
      leave.type = prepared.type;
      leave.leaveTypeId = prepared.leaveTypeId;
      leave.days = prepared.days;
      leave.halfDay = prepared.halfDay;
    }

    if (input.reason !== undefined) {
      leave.reason = input.reason;
    }
    if (input.adminComment !== undefined) {
      leave.adminComment = input.adminComment;
    }
    if (input.deductDays !== undefined) {
      leave.deductDays = input.deductDays;
    }

    const saved = await this.leavesRepository.save(leave);
    if (wasApproved && (datesChanged || typeChanged || halfDayChanged)) {
      // Move the attendance rows the approval wrote to the new dates
      const newDates = new Set(this.leaveWorkingDates(saved));
      await this.clearLeaveAttendance(saved.employeeId, oldDates.filter((d) => !newDates.has(d)));
      await this.writeLeaveAttendance(saved);
      await this.hrContext
        .notifyEmployee(
          saved.employee,
          'Approved leave changed',
          `HR changed your approved leave to ${saved.type}, ${saved.startDate} → ${saved.endDate} (${saved.days} day(s)).`,
          { type: 'LEAVE_UPDATED', leaveId: saved.id },
          'push',
        )
        .catch(() => undefined);
    }
    return saved;
  }

  /** Refuse dates that overlap another approved or pending leave of the same person. */
  private async assertNoOverlap(employeeId: string, startDate: string, endDate: string, excludeId?: string) {
    const clash = await this.leavesRepository
      .createQueryBuilder('leave')
      .where('leave.employeeId = :employeeId', { employeeId })
      .andWhere('UPPER(leave.status) IN (:...statuses)', { statuses: ['APPROVED', 'PENDING'] })
      .andWhere('leave.startDate <= :endDate AND leave.endDate >= :startDate', { startDate, endDate })
      .andWhere(excludeId ? 'leave.id != :excludeId' : '1=1', { excludeId })
      .getOne();
    if (clash) {
      throw new BadRequestException(
        String(clash.status).toUpperCase() === 'APPROVED'
          ? 'Leave already exists in this date range'
          : 'You already have a pending leave request for these dates',
      );
    }
  }

  async delete(id: string, actorUserId?: string): Promise<void> {
    const leave = await this.findOne(id);
    if (!leave) {
      throw new NotFoundException('Leave record not found');
    }
    // Take back the attendance days an approved leave wrote
    const autoDates = String(leave.status).toUpperCase() === 'APPROVED' ? this.leaveWorkingDates(leave) : [];
    await this.leavesRepository.remove(leave);
    if (autoDates.length) await this.clearLeaveAttendance(leave.employeeId, autoDates);
    await this.tellAboutWithdrawal(leave, actorUserId).catch(() => undefined);
  }

  /**
   * The employee withdrew their own request: tell their manager (or HR when
   * there is none). Someone else removed it: tell the employee.
   */
  private async tellAboutWithdrawal(leave: Leave, actorUserId?: string) {
    const employee = leave.employee;
    if (!employee) return;
    const dates = `${leave.startDate} → ${leave.endDate}`;
    const meta = { type: 'LEAVE_WITHDRAWN', leaveId: leave.id };
    if (actorUserId && actorUserId === employee.userId) {
      if (String(leave.status).toUpperCase() !== 'PENDING') return;
      const name = employee.user
        ? `${employee.user.firstName || ''} ${employee.user.lastName || ''}`.trim() || 'A team member'
        : 'A team member';
      const msg = `${name} withdrew their ${leave.type} leave request (${dates}).`;
      const sent = await this.hrContext.notifyManagerOf(employee, 'Leave request withdrawn', msg, meta);
      if (!sent) await this.hrContext.notifyHr(employee.companyId, 'Leave request withdrawn', msg, meta);
      return;
    }
    await this.hrContext.notifyEmployee(
      employee,
      'Leave request removed',
      `Your ${leave.type} leave (${dates}) was removed by HR.`,
      meta,
      'push',
    );
  }
}