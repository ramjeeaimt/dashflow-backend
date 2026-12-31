import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, LessThanOrEqual, MoreThanOrEqual, In } from 'typeorm';
import { WFHRequest } from './wfh-request.entity';
import { CreateWFHRequestDto, UpdateWFHRequestStatusDto } from './dto/wfh-request.dto';
import { Employee } from '../employees/employee.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { Leave } from '../leaves/leave.entity';
import { Attendance } from '../attendance/attendance.entity';

const istToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
const prefix = (companyName?: string | null) => (companyName ? `${companyName}: ` : '');

@Injectable()
export class WFHRequestsService {
  constructor(
    @InjectRepository(WFHRequest)
    private wfhRepository: Repository<WFHRequest>,
    @InjectRepository(Employee)
    private employeeRepository: Repository<Employee>,
    private readonly notificationsService: NotificationsService,
    @InjectRepository(Leave)
    private leaveRepository: Repository<Leave>,
    @InjectRepository(Attendance)
    private attendanceRepository: Repository<Attendance>,
  ) { }

  async create(dto: CreateWFHRequestDto): Promise<WFHRequest> {
    const employee = await this.employeeRepository.findOne({
      where: [{ id: dto.employeeId }, { userId: dto.employeeId }],
      relations: ['user', 'company'],
    });

    if (!employee) {
      throw new NotFoundException('Employee not found');
    }

    if (dto.startDate > dto.endDate) {
      throw new BadRequestException('Start date cannot be after end date');
    }

    // Conflict check
    const conflict = await this.wfhRepository.findOne({
      where: {
        employeeId: employee.id,
        status: 'APPROVED',
        startDate: LessThanOrEqual(dto.endDate),
        endDate: MoreThanOrEqual(dto.startDate),
      },
    });

    if (conflict) {
      throw new BadRequestException('Approved Work From Home request already exists in this date range');
    }

    const pendingClash = await this.wfhRepository.findOne({
      where: {
        employeeId: employee.id,
        status: 'PENDING',
        startDate: LessThanOrEqual(dto.endDate),
        endDate: MoreThanOrEqual(dto.startDate),
      },
    });
    if (pendingClash) {
      throw new BadRequestException('You already have a pending Work From Home request for these dates');
    }

    // A full-day approved leave on those dates: no need to work from home
    const leaveClash = await this.leaveRepository.find({
      where: {
        employeeId: employee.id,
        status: In(['APPROVED', 'approved']),
        startDate: LessThanOrEqual(dto.endDate),
        endDate: MoreThanOrEqual(dto.startDate),
      },
    });
    if (leaveClash.some((l) => !l.halfDay)) {
      throw new BadRequestException('You have approved leave in this date range');
    }

    const request = this.wfhRepository.create({
      ...dto,
      employeeId: employee.id,
      status: 'PENDING',
    });

    const saved = await this.wfhRepository.save(request);

    // Notify Admin
    try {
      await this.notificationsService.send({
        title: `${prefix(employee.company?.name)}New Work From Home Request`,
        message: `${employee.user?.firstName || 'An employee'} has requested Work From Home from ${dto.startDate} to ${dto.endDate}.`,
        type: 'both',
        recipientFilter: 'admin',
        companyId: employee.companyId,
        excludeUserIds: employee.userId ? [employee.userId] : undefined,
        metadata: {
          type: 'WFH_REQUEST',
          employeeName: employee.user?.firstName || 'An employee',
          requestId: saved.id,
        },
      });
    } catch (err) {
      console.error('[WFHRequestsService] Notification error:', err.message);
    }

    return saved;
  }

  async findAll(filters?: any): Promise<WFHRequest[]> {
    const query = this.wfhRepository
      .createQueryBuilder('wfh')
      .leftJoinAndSelect('wfh.employee', 'employee')
      .leftJoinAndSelect('employee.user', 'user')
      .orderBy('wfh.createdAt', 'DESC');

    if (filters?.companyId) {
      query.andWhere('employee.companyId = :companyId', { companyId: filters.companyId });
    }

    if (filters?.employeeIds) {
      if (!filters.employeeIds.length) return [];
      query.andWhere('wfh.employeeId IN (:...employeeIds)', { employeeIds: filters.employeeIds });
    }

    if (filters?.status) {
      const status = String(filters.status).toUpperCase();
      if (!['PENDING', 'APPROVED', 'REJECTED'].includes(status)) return [];
      query.andWhere('wfh.status = :status', { status });
    }

    return query.getMany();
  }

  /**
   * WFH requests overlapping a date window for one employee, keyed on the
   * employee primary key (`findAll` keys on employee.userId instead).
   */
  async findForEmployeeInRange(
    employeeId: string,
    startDate: string,
    endDate: string,
  ): Promise<WFHRequest[]> {
    return this.wfhRepository
      .createQueryBuilder('wfh')
      .where('wfh.employeeId = :employeeId', { employeeId })
      .andWhere('wfh.startDate <= :endDate AND wfh.endDate >= :startDate', {
        startDate,
        endDate,
      })
      .orderBy('wfh.startDate', 'DESC')
      .getMany();
  }

  async findOne(id: string): Promise<WFHRequest> {
    const request = await this.wfhRepository.findOne({
      where: { id },
      relations: ['employee', 'employee.user', 'employee.company'],
    });
    if (!request) throw new NotFoundException('Work From Home Request not found');
    return request;
  }

  async updateStatus(id: string, dto: UpdateWFHRequestStatusDto, actorUserId?: string): Promise<WFHRequest> {
    const request = await this.findOne(id);
    const next = String(dto.status).toUpperCase();
    if (String(request.status).toUpperCase() === next) {
      throw new BadRequestException(`This request is already ${next.toLowerCase()}`);
    }
    request.status = next;
    if (dto.adminComment) request.adminComment = dto.adminComment;

    const updated = await this.wfhRepository.save(request);

    // Approved for a day already checked in (today): that day becomes a WFH day
    if (next === 'APPROVED') {
      await this.markTodayAsWfh(updated).catch((err) =>
        console.error('[WFHRequestsService] Could not update today\'s attendance:', err?.message),
      );
    }

    // Notify Employee (not when they decided it themselves, and never with no recipient)
    try {
      const userId = updated.employee?.userId;
      if (userId && userId !== actorUserId) await this.notificationsService.send({
        title: `${prefix(updated.employee?.company?.name)}Work From Home Request ${updated.status}`,
        message: `Your Work From Home request has been ${updated.status.toLowerCase()}.`,
        type: 'both',
        recipientFilter: 'employees',
        recipientIds: [userId],
        companyId: updated.employee?.companyId || '',
        metadata: {
          type: 'WFH_STATUS',
          requestId: updated.id,
          status: updated.status,
        },
      });
    } catch (err) {
      console.error('[WFHRequestsService] Notification error:', err.message);
    }

    return updated;
  }

  async isEmployeeOnWFH(employeeId: string, date: string): Promise<boolean> {
    const request = await this.wfhRepository.findOne({
      where: {
        employeeId,
        status: 'APPROVED',
        startDate: LessThanOrEqual(date),
        endDate: MoreThanOrEqual(date),
      },
    });
    return !!request;
  }

  /** Today's attendance row, when the approved request covers today: location WFH, status wfh unless late. */
  private async markTodayAsWfh(request: WFHRequest) {
    const today = istToday();
    if (String(request.startDate).slice(0, 10) > today || String(request.endDate).slice(0, 10) < today) return;
    const row = await this.attendanceRepository.findOne({ where: { employeeId: request.employeeId, date: today as any } });
    if (!row?.checkInTime) return;
    row.location = 'WFH';
    if (['present', 'early_checkin'].includes(row.status)) row.status = 'wfh';
    row.notes = [row.notes, 'Work from home approved after check-in'].filter(Boolean).join(' | ');
    await this.attendanceRepository.save(row);
  }

  async delete(id: string, actorUserId?: string): Promise<void> {
    const request = await this.findOne(id);
    if (!request) {
      throw new NotFoundException('Work from home request not found');
    }
    await this.wfhRepository.remove(request);
    await this.tellAboutWithdrawal(request, actorUserId).catch((err) =>
      console.error('[WFHRequestsService] Withdrawal notification failed:', err?.message),
    );
  }

  /** The employee withdrew it: tell the admins. Someone else removed it: tell the employee. */
  private async tellAboutWithdrawal(request: WFHRequest, actorUserId?: string) {
    const employee = request.employee;
    if (!employee?.companyId) return;
    const dates = `${String(request.startDate).slice(0, 10)} → ${String(request.endDate).slice(0, 10)}`;
    const name = `${employee.user?.firstName || ''} ${employee.user?.lastName || ''}`.trim() || 'An employee';
    const title = prefix(employee.company?.name);
    if (actorUserId && actorUserId === employee.userId) {
      if (String(request.status).toUpperCase() !== 'PENDING') return;
      await this.notificationsService.send({
        title: `${title}Work From Home request withdrawn`,
        message: `${name} withdrew their Work From Home request (${dates}).`,
        type: 'push',
        recipientFilter: 'admin',
        companyId: employee.companyId,
        excludeUserIds: [employee.userId],
        metadata: { type: 'WFH_WITHDRAWN', requestId: request.id },
      });
      return;
    }
    if (!employee.userId) return;
    await this.notificationsService.send({
      title: `${title}Work From Home request removed`,
      message: `Your Work From Home request (${dates}) was removed by HR.`,
      type: 'push',
      recipientFilter: 'employees',
      recipientIds: [employee.userId],
      companyId: employee.companyId,
      metadata: { type: 'WFH_WITHDRAWN', requestId: request.id },
    });
  }
}
