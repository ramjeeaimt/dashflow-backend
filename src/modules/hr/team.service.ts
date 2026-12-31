import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Between, In, Repository } from 'typeorm';
import { Leave } from '../leaves/leave.entity';
import { Attendance } from '../attendance/attendance.entity';
import { computeWorkHours } from '../attendance/attendance.service';
import { Employee } from '../employees/employee.entity';
import { Expense } from '../finance/entities/expense.entity';
import { OvertimeRequest } from '../overtime/overtime-request.entity';
import {
  AttendanceRegularization,
  CompOffRequest,
  EmployeeLoan,
  Shift,
  ShiftRosterEntry,
} from './hr.entities';
import { HrContext, countWorkingDays, dateOnly, employeeName, todayIst } from './hr.common';
import {
  AssignShiftDto,
  DecisionDto,
  OvertimeDto,
  RegularizationDto,
  RosterUpdateDto,
  ShiftDto,
} from './hr.dto';

const minutesOf = (t?: string | null) => {
  if (!t) return null;
  const [h, m] = String(t).split(':').map(Number);
  return h * 60 + (m || 0);
};

@Injectable()
export class TeamService {
  constructor(
    private readonly ctx: HrContext,
    @InjectRepository(Leave) private readonly leaves: Repository<Leave>,
    @InjectRepository(Attendance) private readonly attendance: Repository<Attendance>,
    @InjectRepository(AttendanceRegularization) private readonly regs: Repository<AttendanceRegularization>,
    @InjectRepository(CompOffRequest) private readonly compOffs: Repository<CompOffRequest>,
    @InjectRepository(OvertimeRequest) private readonly overtime: Repository<OvertimeRequest>,
    @InjectRepository(Expense) private readonly expenses: Repository<Expense>,
    @InjectRepository(EmployeeLoan) private readonly loans: Repository<EmployeeLoan>,
    @InjectRepository(Shift) private readonly shifts: Repository<Shift>,
    @InjectRepository(ShiftRosterEntry) private readonly roster: Repository<ShiftRosterEntry>,
  ) {}

  private brief(e?: Employee | null) {
    if (!e) return null;
    return {
      id: e.id,
      name: employeeName(e),
      employeeCode: e.employeeCode,
      avatar: e.avatar || (e.user as any)?.avatar || null,
      designation: e.designation?.name || (e as any).designation?.title || e.role || null,
      department: e.department?.name || null,
    };
  }

  // ── Org chart & my team ─────────────────────────────────────────────────

  async orgChart(user: any) {
    const companyId = this.ctx.companyId(user);
    const emps = await this.ctx.employees.find({
      where: { companyId, isDeleted: false, status: In(['active', 'Active']) },
      relations: ['user', 'department', 'designation'],
    });
    return emps.map((e) => ({ ...this.brief(e), reportingManagerId: e.reportingManagerId || null }));
  }

  async myTeam(user: any) {
    const me = await this.ctx.meOrFail(user);
    const reports = await this.ctx.employees.find({
      where: { reportingManagerId: me.id, isDeleted: false, status: In(['active', 'Active']) } as any,
      relations: ['user', 'department', 'designation'],
    });
    const today = todayIst();
    const att = reports.length
      ? await this.attendance.find({ where: { employeeId: In(reports.map((r) => r.id)), date: today as any } })
      : [];
    const onLeave = reports.length
      ? await this.leaves.createQueryBuilder('l')
          .where('l.employeeId IN (:...ids)', { ids: reports.map((r) => r.id) })
          .andWhere("UPPER(l.status) = 'APPROVED'")
          .andWhere('l.startDate <= :d AND l.endDate >= :d', { d: today })
          .getMany()
      : [];
    const manager = me.reportingManagerId
      ? await this.ctx.employees.findOne({ where: { id: me.reportingManagerId }, relations: ['user', 'designation', 'department'] })
      : null;
    return {
      manager: this.brief(manager),
      reports: reports.map((r) => {
        const a = att.find((x) => x.employeeId === r.id);
        const leave = onLeave.find((l) => l.employeeId === r.id);
        return {
          ...this.brief(r),
          today: leave ? 'on_leave' : a ? (a.checkOutTime ? 'checked_out' : a.status) : 'not_in',
          checkInTime: a?.checkInTime || null,
        };
      }),
    };
  }

  // ── Approvals inbox ─────────────────────────────────────────────────────

  /**
   * Everything waiting for the caller. HR sees the whole company; a manager
   * sees their direct reports. Leaves show HR the ones waiting on a final
   * decision and managers the ones waiting on them.
   */
  async approvals(user: any) {
    const isHr = this.ctx.isHr(user);
    const companyId = this.ctx.companyId(user);
    let scopeIds: string[] | null = null;
    if (!isHr) {
      const me = await this.ctx.meOrFail(user);
      scopeIds = await this.ctx.directReportIds(me.id);
      if (!scopeIds.length) return { isHr, isManager: false, items: [] };
    }
    const empWhere = (extra: any = {}) =>
      scopeIds ? { employeeId: In(scopeIds), ...extra } : { companyId, ...extra };

    const leaveQb = this.leaves.createQueryBuilder('l')
      .leftJoinAndSelect('l.employee', 'e')
      .leftJoinAndSelect('e.user', 'u')
      .where("UPPER(l.status) = 'PENDING'");
    if (scopeIds) leaveQb.andWhere('l.employeeId IN (:...ids)', { ids: scopeIds }).andWhere("l.managerStatus = 'pending'");
    else leaveQb.andWhere('e.companyId = :companyId', { companyId });

    const rel = ['employee', 'employee.user'];
    const [leaves, regs, compOffs, overtime, claims, loans] = await Promise.all([
      leaveQb.orderBy('l.createdAt', 'ASC').getMany(),
      this.regs.find({ where: empWhere({ status: 'pending' }), relations: rel, order: { createdAt: 'ASC' } }),
      this.compOffs.find({ where: empWhere({ status: 'pending' }), relations: rel, order: { createdAt: 'ASC' } }),
      this.overtime.find({ where: empWhere({ status: 'pending' }) as any, relations: rel, order: { createdAt: 'ASC' } }),
      this.expenses.find({ where: empWhere({ status: 'pending', isClaim: true }) as any, relations: rel, order: { createdAt: 'ASC' } }),
      isHr ? this.loans.find({ where: { companyId, status: 'pending' }, relations: rel, order: { createdAt: 'ASC' } }) : Promise.resolve([]),
    ]);

    const who = (e: any) => ({ employeeId: e?.id, employeeName: employeeName(e), employeeCode: e?.employeeCode });
    const items = [
      ...leaves.map((l) => ({
        kind: 'leave', id: l.id, ...who(l.employee), createdAt: l.createdAt,
        title: `${l.type} · ${l.days ?? ''}${l.days ? ' day(s)' : ''}`.replace(' · ', l.days ? ' · ' : ''),
        detail: `${dateOnly(l.startDate)} → ${dateOnly(l.endDate)}: ${l.reason}`,
        managerStatus: l.managerStatus || null, managerName: l.managerName || null,
      })),
      ...regs.map((r) => ({
        kind: 'regularization', id: r.id, ...who(r.employee), createdAt: r.createdAt,
        title: `Attendance fix for ${r.date}`,
        detail: `In ${r.checkIn || '—'} · Out ${r.checkOut || '—'}: ${r.reason}`,
      })),
      ...compOffs.map((c) => ({
        kind: 'comp_off', id: c.id, ...who(c.employee), createdAt: c.createdAt,
        title: `Comp-off · ${c.days} day`, detail: `Worked on ${c.workDate}: ${c.reason}`,
      })),
      ...overtime.map((o) => ({
        kind: 'overtime', id: o.id, ...who(o.employee), createdAt: o.createdAt,
        title: `Overtime · ${o.hours} h`, detail: `${o.date}: ${o.description || ''}`,
      })),
      ...claims.map((c) => ({
        kind: 'claim', id: c.id, ...who(c.employee), createdAt: c.createdAt,
        title: `Expense claim · ₹${Number(c.amount).toLocaleString('en-IN')}`,
        detail: `${c.title} (${c.category})${c.description ? `: ${c.description}` : ''}`,
        attachmentUrl: c.attachmentUrl || null,
      })),
      ...loans.map((l) => ({
        kind: 'loan', id: l.id, ...who(l.employee), createdAt: l.createdAt,
        title: `${l.type === 'advance' ? 'Salary advance' : 'Loan'} · ₹${Number(l.amount).toLocaleString('en-IN')}`,
        detail: `₹${Number(l.monthlyInstallment).toLocaleString('en-IN')}/month: ${l.reason}`,
      })),
    ].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

    return { isHr, isManager: Boolean(scopeIds?.length), items };
  }

  /** First-level decision on a leave by the reporting manager. */
  async managerLeaveDecision(user: any, id: string, dto: DecisionDto) {
    const leave = await this.leaves.findOne({ where: { id }, relations: ['employee', 'employee.user'] });
    if (!leave) throw new NotFoundException('Leave not found');
    const me = await this.ctx.meOrFail(user);
    this.ctx.assertSameCompany(user, leave.employee?.companyId);
    if (leave.employee?.reportingManagerId !== me.id) {
      throw new BadRequestException('Only the reporting manager can give the first approval');
    }
    if (String(leave.status).toUpperCase() !== 'PENDING' || leave.managerStatus !== 'pending') {
      throw new BadRequestException('This leave is no longer waiting for you');
    }
    leave.managerStatus = dto.decision === 'approve' ? 'approved' : 'rejected';
    leave.managerEmployeeId = me.id;
    leave.managerName = employeeName(me);
    leave.managerComment = dto.note || null;
    leave.managerActedAt = new Date();
    if (dto.decision === 'reject') {
      leave.status = 'REJECTED';
      leave.adminComment = dto.note || 'Rejected by reporting manager';
      leave.reviewedBy = user.id;
      leave.reviewedByName = employeeName(me);
      // A manager's "no" is not a penalty: no extra salary deduction on its own
      leave.deductDays = 1;
    }
    await this.leaves.save(leave);
    if (dto.decision === 'approve') {
      await this.ctx.notifyHr(leave.employee.companyId, 'Leave ready for final approval',
        `${employeeName(me)} approved ${employeeName(leave.employee)}'s leave (${dateOnly(leave.startDate)} → ${dateOnly(leave.endDate)}).`,
        { type: 'LEAVE_MANAGER_APPROVED', leaveId: leave.id });
    }
    await this.ctx.notifyEmployee(leave.employee,
      dto.decision === 'approve' ? 'Manager approved your leave' : 'Leave rejected',
      dto.decision === 'approve'
        ? `${employeeName(me)} approved your leave. It now goes to HR for final approval.`
        : `${employeeName(me)} rejected your leave${dto.note ? `: ${dto.note}` : '.'}`,
      { type: 'LEAVE_STATUS', leaveId: leave.id }, 'push');
    return leave;
  }

  // ── Attendance regularization ───────────────────────────────────────────

  async requestRegularization(user: any, dto: RegularizationDto) {
    const emp = await this.ctx.meOrFail(user);
    const date = dto.date.slice(0, 10);
    const today = todayIst();
    const settings = await this.ctx.settings(emp.companyId);
    if (date > today) throw new BadRequestException('You cannot correct a future day');
    const oldest = new Date(Date.parse(`${today}T00:00:00Z`) - settings.regularizationWindowDays * 86400000).toISOString().slice(0, 10);
    if (date < oldest) {
      throw new BadRequestException(`Corrections are allowed for the last ${settings.regularizationWindowDays} days only`);
    }
    if (!dto.checkIn && !dto.checkOut) throw new BadRequestException('Give the correct check-in or check-out time');
    if (dto.checkIn && dto.checkOut && minutesOf(dto.checkOut)! <= minutesOf(dto.checkIn)!) {
      throw new BadRequestException('Check-out must be after check-in');
    }
    if (await this.regs.findOne({ where: { employeeId: emp.id, date, status: 'pending' } })) {
      throw new ConflictException('You already have a pending correction for that day');
    }
    const att = await this.attendance.findOne({ where: { employeeId: emp.id, date: date as any } });
    if (!att && !dto.checkIn) throw new BadRequestException('There is no attendance that day, so the check-in time is needed');
    const row = await this.regs.save(this.regs.create({
      companyId: emp.companyId, employeeId: emp.id, date,
      checkIn: dto.checkIn || null, checkOut: dto.checkOut || null, reason: dto.reason,
      previous: att ? { status: att.status, checkInTime: att.checkInTime, checkOutTime: att.checkOutTime } : null,
    }));
    const msg = `${employeeName(emp)} asked to correct attendance for ${date}.`;
    const sent = await this.ctx.notifyManagerOf(emp, 'Attendance correction request', msg, { type: 'REGULARIZATION', id: row.id });
    if (!sent) await this.ctx.notifyHr(emp.companyId, 'Attendance correction request', msg, { type: 'REGULARIZATION', id: row.id });
    return row;
  }

  async myRegularizations(user: any) {
    const emp = await this.ctx.meOrFail(user);
    return this.regs.find({ where: { employeeId: emp.id }, order: { createdAt: 'DESC' }, take: 100 });
  }

  async decideRegularization(user: any, id: string, dto: DecisionDto) {
    const row = await this.regs.findOne({ where: { id }, relations: ['employee', 'employee.user', 'employee.company'] });
    if (!row) throw new NotFoundException('Request not found');
    await this.ctx.assertCanApprove(user, row.employee);
    if (row.status !== 'pending') throw new BadRequestException('This request was already decided');
    row.status = dto.decision === 'approve' ? 'approved' : 'rejected';
    row.reviewedById = user.id;
    row.reviewedByName = this.ctx.actorName(user);
    row.reviewedAt = new Date();
    row.reviewNote = dto.note || null;

    if (row.status === 'approved') {
      let att = await this.attendance.findOne({ where: { employeeId: row.employeeId, date: row.date as any } });
      if (!att) att = this.attendance.create({ employeeId: row.employeeId, date: row.date as any });
      if (row.checkIn) att.checkInTime = `${row.checkIn}:00`;
      if (row.checkOut) att.checkOutTime = `${row.checkOut}:00`;
      if (att.checkInTime && att.checkOutTime) {
        const { workHours, overtime } = computeWorkHours(att.checkInTime, att.checkOutTime, att.personalAwayMinutes || 0);
        att.workHours = workHours;
        att.overtime = overtime;
      }
      if (!att.status || ['absent', 'half-day', 'late'].includes(att.status)) att.status = 'present';
      // An approved correction also clears the missed-checkout / late penalty
      att.lateDeductionWaived = true;
      att.lateDeductionWaivedBy = row.reviewedByName;
      att.lateDeductionWaivedReason = `Attendance correction approved: ${row.reason}`.slice(0, 500);
      att.isOut = false;
      att.notes = [att.notes, `Corrected by ${row.reviewedByName}`].filter(Boolean).join(' | ');
      await this.attendance.save(att);
    }
    await this.regs.save(row);
    await this.ctx.notifyEmployee(row.employee, `Attendance correction ${row.status}`,
      `Your correction for ${row.date} was ${row.status}${dto.note ? `: ${dto.note}` : '.'}`, { type: 'REGULARIZATION' }, 'push');
    return row;
  }

  // ── Overtime ────────────────────────────────────────────────────────────

  async requestOvertime(user: any, dto: OvertimeDto) {
    const emp = await this.ctx.meOrFail(user);
    const date = dto.date.slice(0, 10);
    const today = todayIst();
    if (date > today) throw new BadRequestException('Overtime can only be claimed after it is worked');
    // How far back a claim may go is a company setting (30 days by default)
    const settings = await this.ctx.settings(emp.companyId);
    const windowDays = Math.max(1, Number(settings.overtimeMaxDaysBack) || Number(settings.regularizationWindowDays) || 30);
    const oldest = new Date(Date.parse(`${today}T00:00:00Z`) - windowDays * 86400000).toISOString().slice(0, 10);
    if (date < oldest) {
      throw new BadRequestException(`Overtime can be claimed for the last ${windowDays} days only`);
    }
    if (await this.overtime.findOne({ where: { employeeId: emp.id, date, status: In(['pending', 'approved']) } })) {
      throw new ConflictException('You already claimed overtime for that day');
    }

    // The claim must match the attendance for that day
    const att = await this.attendance.findOne({ where: { employeeId: emp.id, date: date as any } });
    if (!att?.checkInTime) {
      throw new BadRequestException('There is no check-in on that day, so overtime cannot be claimed. Ask for an attendance correction first.');
    }
    // With the cap off, any hours up to 16 may be claimed (the DTO limit); a check-in is still needed.
    if (settings.overtimeCapToWorkedHours !== false) {
      if (!att.checkOutTime) {
        throw new BadRequestException('Check out for that day first, so the hours worked are known.');
      }
      const { workHours } = computeWorkHours(att.checkInTime, att.checkOutTime, att.personalAwayMinutes || 0);
      // Shift length used when the person has no shift (8 h by default)
      const defaultShift = Number(settings.defaultShiftHours) > 0 ? Number(settings.defaultShiftHours) : 8;
      const overDefault = Math.max(0, workHours - defaultShift);
      const company = emp.company || (await this.ctx.company(emp.companyId));
      let allowed: number;
      if (countWorkingDays(date, date, company as any) === 0) {
        // Holiday or weekly off: every hour worked is extra
        allowed = workHours;
      } else {
        // Beyond the person's own shift, or beyond the default shift length when no shift is set
        const shiftStart = emp.startTime || emp.checkInTime || company?.openingTime;
        const shiftEnd = emp.endTime || company?.closingTime;
        const shiftHours = shiftStart && shiftEnd ? computeWorkHours(shiftStart, shiftEnd).workHours : 0;
        allowed = shiftHours > 0 ? Math.max(overDefault, workHours - shiftHours) : overDefault;
      }
      allowed = Math.max(0, Math.round(allowed * 100) / 100);
      if (dto.hours > allowed + 0.25) {
        throw new BadRequestException(
          allowed > 0
            ? `Your attendance on ${date} shows ${allowed} h beyond your shift (${workHours} h worked), so you can claim at most that.`
            : `Your attendance on ${date} shows no time beyond your shift (${workHours} h worked). Ask for an attendance correction if it is wrong.`,
        );
      }
    }
    const row = await this.overtime.save(this.overtime.create({
      employeeId: emp.id, companyId: emp.companyId, date, hours: dto.hours, description: dto.description, status: 'pending',
    }));
    const msg = `${employeeName(emp)} claimed ${dto.hours} h overtime on ${date}.`;
    const sent = await this.ctx.notifyManagerOf(emp, 'Overtime request', msg, { type: 'OVERTIME', id: row.id });
    if (!sent) await this.ctx.notifyHr(emp.companyId, 'Overtime request', msg, { type: 'OVERTIME', id: row.id });
    return row;
  }

  async myOvertime(user: any) {
    const emp = await this.ctx.meOrFail(user);
    return this.overtime.find({ where: { employeeId: emp.id }, order: { createdAt: 'DESC' }, take: 100 });
  }

  async overtimeList(user: any, month?: number, year?: number) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    const where: any = { companyId };
    if (month && year) {
      const last = new Date(year, month, 0).getDate();
      where.date = Between(`${year}-${String(month).padStart(2, '0')}-01`, `${year}-${String(month).padStart(2, '0')}-${last}`);
    }
    const rows = await this.overtime.find({ where, relations: ['employee', 'employee.user'], order: { date: 'DESC' }, take: 500 });
    return rows.map((r) => ({ ...r, employeeName: employeeName(r.employee), employee: undefined }));
  }

  /** The owner withdraws a claim that is still pending. Needs a route: DELETE /hr/overtime/:id. */
  async withdrawOvertime(user: any, id: string) {
    const row = await this.overtime.findOne({ where: { id }, relations: ['employee', 'employee.user'] });
    if (!row) throw new NotFoundException('Overtime request not found');
    const me = await this.ctx.meOrFail(user);
    if (row.employeeId !== me.id) throw new BadRequestException('You can only withdraw your own overtime claim');
    if (row.status !== 'pending') throw new BadRequestException('Only a pending claim can be withdrawn');
    await this.overtime.remove(row);
    const msg = `${employeeName(me)} withdrew their ${row.hours} h overtime claim for ${row.date}.`;
    const sent = await this.ctx.notifyManagerOf(me, 'Overtime claim withdrawn', msg, { type: 'OVERTIME_WITHDRAWN', id });
    if (!sent) await this.ctx.notifyHr(me.companyId, 'Overtime claim withdrawn', msg, { type: 'OVERTIME_WITHDRAWN', id });
    return { withdrawn: true };
  }

  async decideOvertime(user: any, id: string, dto: DecisionDto) {
    const row = await this.overtime.findOne({ where: { id }, relations: ['employee', 'employee.user'] });
    if (!row) throw new NotFoundException('Overtime request not found');
    await this.ctx.assertCanApprove(user, row.employee);
    if (row.status !== 'pending') throw new BadRequestException('This request was already decided');
    row.status = dto.decision === 'approve' ? 'approved' : 'rejected';
    row.approvedById = user.id;
    row.reviewedByName = this.ctx.actorName(user);
    row.reviewedAt = new Date();
    row.reviewNote = dto.note || null;
    await this.overtime.save(row);
    await this.ctx.notifyEmployee(row.employee, `Overtime ${row.status}`,
      `Your ${row.hours} h overtime on ${row.date} was ${row.status}.`, { type: 'OVERTIME' }, 'push');
    return row;
  }

  // ── Shifts & roster ─────────────────────────────────────────────────────

  async listShifts(user: any) {
    const companyId = this.ctx.companyId(user);
    const rows = await this.shifts.find({ where: { companyId }, order: { startTime: 'ASC' } });
    const counts = rows.length
      ? await this.ctx.employees.createQueryBuilder('e')
          .select('e.shiftId', 'shiftId').addSelect('COUNT(*)', 'n')
          .where('e.companyId = :companyId AND e.isDeleted = false', { companyId })
          .andWhere('e.shiftId IS NOT NULL')
          .groupBy('e.shiftId').getRawMany()
      : [];
    return rows.map((s) => ({ ...s, employeeCount: Number(counts.find((c) => c.shiftId === s.id)?.n || 0) }));
  }

  async saveShift(user: any, dto: ShiftDto, id?: string) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    let row: Shift;
    if (id) {
      const found = await this.shifts.findOne({ where: { id } });
      if (!found) throw new NotFoundException('Shift not found');
      this.ctx.assertSameCompany(user, found.companyId);
      row = Object.assign(found, dto);
    } else {
      row = this.shifts.create({ ...dto, companyId });
    }
    if (row.isDefault) await this.shifts.update({ companyId }, { isDefault: false });
    const saved = await this.shifts.save(row);
    // Keep everyone on this shift in step with its timings
    if (id) {
      await this.ctx.employees.update({ shiftId: saved.id } as any, { startTime: saved.startTime, endTime: saved.endTime });
    }
    return saved;
  }

  async deleteShift(user: any, id: string) {
    this.ctx.assertHr(user);
    const row = await this.shifts.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Shift not found');
    this.ctx.assertSameCompany(user, row.companyId);
    const inUse = await this.ctx.employees.count({ where: { shiftId: id, isDeleted: false } as any });
    if (inUse) throw new BadRequestException(`${inUse} employee(s) are on this shift. Move them first.`);
    await this.roster.update({ shiftId: id }, { shiftId: null });
    await this.shifts.remove(row);
    return { deleted: true };
  }

  async assignShift(user: any, shiftId: string, dto: AssignShiftDto) {
    this.ctx.assertHr(user);
    const shift = await this.shifts.findOne({ where: { id: shiftId } });
    if (!shift) throw new NotFoundException('Shift not found');
    this.ctx.assertSameCompany(user, shift.companyId);
    if (!dto.employeeIds.length) return { updated: 0 };
    const res = await this.ctx.employees.update(
      { id: In(dto.employeeIds), companyId: shift.companyId },
      { shiftId: shift.id, startTime: shift.startTime, endTime: shift.endTime } as any,
    );
    // Tell the people moved to this shift (not the HR person who did it).
    const moved = await this.ctx.employees.find({
      where: { id: In(dto.employeeIds), companyId: shift.companyId, isDeleted: false },
      select: ['id', 'userId'],
    });
    await this.ctx.notifyUsers(
      shift.companyId,
      moved.map((e) => e.userId).filter((id) => id && id !== user?.id),
      'Your shift changed',
      `You are now on the ${shift.name || 'new'} shift (${shift.startTime || '?'} to ${shift.endTime || '?'}).`,
      { type: 'SHIFT_CHANGED', shiftId: shift.id },
      'push',
    );
    return { updated: res.affected ?? dto.employeeIds.length };
  }

  async getRoster(user: any, from: string, to: string) {
    this.ctx.assertHr(user);
    if (!from || !to || from > to) throw new BadRequestException('Give a valid from/to range');
    const days = (Date.parse(to) - Date.parse(from)) / 86400000;
    if (days > 62) throw new BadRequestException('Show at most two months at a time');
    const companyId = this.ctx.companyId(user);
    const [emps, entries, shifts] = await Promise.all([
      this.ctx.employees.find({
        where: { companyId, isDeleted: false, status: In(['active', 'Active']) },
        relations: ['user', 'department'],
        order: { employeeCode: 'ASC' },
      }),
      this.roster.find({ where: { companyId, date: Between(from, to) } }),
      this.shifts.find({ where: { companyId } }),
    ]);
    return {
      shifts,
      employees: emps.map((e) => ({ id: e.id, name: employeeName(e), employeeCode: e.employeeCode, department: e.department?.name || null, shiftId: e.shiftId || null })),
      entries: entries.map((r) => ({ employeeId: r.employeeId, date: dateOnly(r.date), shiftId: r.shiftId })),
    };
  }

  async updateRoster(user: any, dto: RosterUpdateDto) {
    this.ctx.assertHr(user);
    const companyId = this.ctx.companyId(user);
    const empIds = [...new Set(dto.cells.map((c) => c.employeeId))];
    const valid = new Set((await this.ctx.employees.find({ where: { id: In(empIds), companyId }, select: ['id'] })).map((e) => e.id));
    const shiftIds = new Set((await this.shifts.find({ where: { companyId }, select: ['id'] })).map((s) => s.id));
    // Batched: one delete per person and one upsert for all set cells (was one query per cell)
    const clears = new Map<string, string[]>();
    const sets = new Map<string, { companyId: string; employeeId: string; date: string; shiftId: string | null }>();
    for (const c of dto.cells) {
      if (!valid.has(c.employeeId)) continue;
      const date = c.date.slice(0, 10);
      const key = `${c.employeeId}|${date}`;
      if (c.shiftId === null || c.shiftId === undefined || c.shiftId === '') {
        sets.delete(key);
        clears.set(c.employeeId, [...(clears.get(c.employeeId) || []), date]);
        continue;
      }
      const shiftId = c.shiftId === 'off' ? null : c.shiftId;
      if (shiftId && !shiftIds.has(shiftId)) throw new BadRequestException('Unknown shift');
      sets.set(key, { companyId, employeeId: c.employeeId, date, shiftId });
    }
    let saved = 0;
    for (const [employeeId, dates] of clears) {
      // A cell cleared and then set again in the same save keeps the later value
      const toClear = dates.filter((d) => !sets.has(`${employeeId}|${d}`));
      if (toClear.length) await this.roster.delete({ employeeId, date: In(toClear) });
      saved += toClear.length;
    }
    const rows = [...sets.values()];
    for (let i = 0; i < rows.length; i += 500) {
      await this.roster.upsert(rows.slice(i, i + 500), ['employeeId', 'date']);
    }
    saved += rows.length;
    // Tell each person whose roster changed (one message, not one per cell).
    const changedDates = new Map<string, string[]>();
    for (const [employeeId, dates] of clears) changedDates.set(employeeId, [...dates]);
    for (const r of rows) changedDates.set(r.employeeId, [...(changedDates.get(r.employeeId) || []), r.date]);
    if (changedDates.size) {
      const people = await this.ctx.employees.find({ where: { id: In([...changedDates.keys()]), companyId }, select: ['id', 'userId'] });
      const all = [...changedDates.values()].flat().sort();
      const range = all.length ? (all[0] === all[all.length - 1] ? all[0] : `${all[0]} to ${all[all.length - 1]}`) : '';
      await this.ctx.notifyUsers(
        companyId,
        people.map((e) => e.userId).filter((id) => id && id !== user?.id),
        'Your shift roster changed',
        `HR updated your shift roster${range ? ` (${range})` : ''}. Open My shifts to see it.`,
        { type: 'ROSTER_CHANGED' },
        'push',
      );
    }
    return { saved };
  }

  async myRoster(user: any, from: string, to: string) {
    if (!from || !to || !/^\d{4}-\d{2}-\d{2}/.test(from) || !/^\d{4}-\d{2}-\d{2}/.test(to) || from > to) {
      throw new BadRequestException('Give a valid from/to range');
    }
    if ((Date.parse(to) - Date.parse(from)) / 86400000 > 62) throw new BadRequestException('Show at most two months at a time');
    const emp = await this.ctx.meOrFail(user);
    const [entries, shifts] = await Promise.all([
      this.roster.find({ where: { employeeId: emp.id, date: Between(from, to) } }),
      this.shifts.find({ where: { companyId: emp.companyId } }),
    ]);
    return {
      regularShift: shifts.find((s) => s.id === emp.shiftId) || null,
      shifts,
      entries: entries.map((r) => ({ date: dateOnly(r.date), shiftId: r.shiftId })),
    };
  }
}
