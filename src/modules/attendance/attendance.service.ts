import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, Between } from 'typeorm';
import { Attendance } from './attendance.entity';
import {
  CheckInDto,
  CheckOutDto,
  CreateAttendanceDto,
} from './dto/attendance.dto';
import { LeavesService } from '../leaves/leaves.service';
import { EmployeeService } from '../employees/employee.service';
import { Employee } from '../employees/employee.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { WFHRequestsService } from '../wfh-requests/wfh-requests.service';
import { MailService } from '../mail/mail.service';


const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Normalises a `date` column (Date or 'YYYY-MM-DD' string) to 'YYYY-MM-DD'. */
function toDateString(value: Date | string): string {
  if (typeof value === 'string') return value.slice(0, 10);
  // en-CA formats as YYYY-MM-DD, and reading it back in the local zone avoids
  // the off-by-one that toISOString() causes for dates east of UTC.
  return value.toLocaleDateString('en-CA');
}

function addDays(date: string, amount: number): string {
  const next = new Date(`${date}T00:00:00`);
  next.setDate(next.getDate() + amount);
  return next.toLocaleDateString('en-CA');
}

function daysBetween(start: string, end: string): number {
  const ms = new Date(`${end}T00:00:00`).getTime() - new Date(`${start}T00:00:00`).getTime();
  return Math.round(ms / (1000 * 60 * 60 * 24)) + 1;
}

@Injectable()
export class AttendanceService {
  // Office coordinates: 26.8604635, 81.0199275

  private readonly OFFICE_LAT = 26.8604635;
  private readonly OFFICE_LNG = 81.0199275;

  //for testing wfo
  // private readonly OFFICE_LAT = 26.8704635;
  // private readonly OFFICE_LNG = 81.0189275;

  private readonly MAX_DISTANCE_METERS = 350;

  constructor(
    @InjectRepository(Attendance)
    private attendanceRepository: Repository<Attendance>,
    private leavesService: LeavesService,
    private employeeService: EmployeeService,
    private notificationsService: NotificationsService,
    private wfhRequestsService: WFHRequestsService,
    private mailService: MailService,
  ) { }

  private calculateDistance(
    lat1: number,
    lon1: number,
    lat2: number,
    lon2: number,
  ): number {
    const R = 6371e3; // metres
    const φ1 = (lat1 * Math.PI) / 180; // φ, λ in radians
    const φ2 = (lat2 * Math.PI) / 180;
    const Δφ = ((lat2 - lat1) * Math.PI) / 180;
    const Δλ = ((lon2 - lon1) * Math.PI) / 180;

    const a =
      Math.sin(Δφ / 2) * Math.sin(Δφ / 2) +
      Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) * Math.sin(Δλ / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

    return R * c; // in metres
  }

  private getISTDateString(): string {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  }

  private getISTTimeParts() {
    const istString = new Date().toLocaleTimeString('en-GB', {
      timeZone: 'Asia/Kolkata',
      hour12: false,
    });
    const [hours, minutes, seconds] = istString.split(':').map(Number);
    return { hours, minutes, seconds, timeString: istString };
  }

  private async getAdminEmails(employee: Employee): Promise<string[]> {
    const adminEmails: string[] = [];
    try {
      // Include the company creator's email if available
      if (employee?.company?.email) {
        adminEmails.push(employee.company.email.trim());
      }

      // Only use the configured admin alert emails from the company settings
      if (employee?.company?.attendanceAlertEmails) {
        const configuredEmails = employee.company.attendanceAlertEmails
          .split(',')
          .map(email => email.trim())
          .filter(Boolean);
        adminEmails.push(...configuredEmails);
      }
    } catch (err) {
      console.error('[AttendanceService] Failed to resolve admin emails:', err);
    }
    // Return unique, non-empty email list
    return [...new Set(adminEmails)].filter(email => !!email);
  }

  async checkIn(checkInDto: CheckInDto): Promise<Attendance> {
    console.log('[AttendanceService] checkIn initiated for employeeId:', checkInDto.employeeId);
    const today = this.getISTDateString();
    console.log('[AttendanceService] Date:', today);

    // 1. Check for Leave
    try {
      const isOnLeave = await this.leavesService.isEmployeeOnLeave(
        checkInDto.employeeId,
        today,
      );
      console.log('[AttendanceService] isOnLeave:', isOnLeave);
      if (isOnLeave) {
        throw new BadRequestException(
          'Cannot check in: Employee is on approved leave today.',
        );
      }
    } catch (e) {
      console.error('[AttendanceService] Error checking leave status:', e);
      throw e;
    }

    // 2. Resolve true Employee Record (handling userId vs employeeId)
    let employeeRecord: Employee | null = null;
    let isWithinOfficeRange = false;
    try {
      // First try as direct Employee ID
      employeeRecord = await this.employeeService.findOne(checkInDto.employeeId);

      // If not found, it might be a userId (common in mobile app)
      if (!employeeRecord) {
        console.log('[AttendanceService] Resolving employee by userId:', checkInDto.employeeId);
        employeeRecord = await this.employeeService.findByUserId(checkInDto.employeeId);
      }

      if (!employeeRecord) {
        console.error('[AttendanceService] No employee found for ID:', checkInDto.employeeId);
        throw new NotFoundException('Employee not found');
      }

      console.log('[AttendanceService] Resolved Employee PK:', employeeRecord.id);

      // Update DTO with the TRUE PK for database integrity
      checkInDto.employeeId = employeeRecord.id;

      const ist = this.getISTTimeParts();
      const checkInTime = ist.timeString;

      // 3. Geofencing Check - apply based on employeeType and workFromHome flag
      const onApprovedWFH = await this.wfhRequestsService.isEmployeeOnWFH(employeeRecord.id, today);
      console.log('[AttendanceService] onApprovedWFH:', onApprovedWFH);

      const requiresGeofenceCheck =
        !onApprovedWFH && (
          employeeRecord.employeeType === 'office' ||
          (employeeRecord.employeeType === 'hybrid' && !employeeRecord.workFromHome)
        );

      if (checkInDto.latitude && checkInDto.longitude) {
        const distance = this.calculateDistance(
          checkInDto.latitude,
          checkInDto.longitude,
          this.OFFICE_LAT,
          this.OFFICE_LNG,
        );
        console.log('[AttendanceService] Distance:', distance, 'MAX:', this.MAX_DISTANCE_METERS);

        if (distance <= this.MAX_DISTANCE_METERS) {
          isWithinOfficeRange = true;
        }

        if (requiresGeofenceCheck && distance > this.MAX_DISTANCE_METERS) {
          throw new ForbiddenException(
            `You are ${Math.round(distance)}m away. You must be within ${this.MAX_DISTANCE_METERS}m of the office to check in.`,
          );
        }
      }

      const targetOpeningTime = employeeRecord.startTime || employeeRecord.checkInTime || (employeeRecord.company ? employeeRecord.company.openingTime : null);

      if (targetOpeningTime) {
        console.log('[AttendanceService] Opening Time (Employee or Company):', targetOpeningTime);
        const ist = this.getISTTimeParts();
        const [openHour, openMinute] = targetOpeningTime
          .split(':')
          .map(Number);
        const openTotalMinutes = openHour * 60 + openMinute;
        const nowTotalMinutes = ist.hours * 60 + ist.minutes;

        // Use company-configured buffer (default 60 min before opening)
        const earlyBuffer = employeeRecord.company?.earlyCheckInBuffer ?? 60;
        const earliestMinutes = openTotalMinutes - earlyBuffer;
        const earliestHour = Math.floor(earliestMinutes / 60);
        const earliestMin = earliestMinutes % 60;

        if (nowTotalMinutes < earliestMinutes) {
          const earliestStr = `${earliestHour.toString().padStart(2, '0')}:${earliestMin.toString().padStart(2, '0')}`;
          throw new ForbiddenException(
            `Check-in is not allowed before ${earliestStr}. Please wait until then.`
          );
        }

        // Use company-configured cutoff (default 240 min = 4 hours after opening)
        const cutoffMinutes = employeeRecord.company?.checkInCutoffMinutes ?? 240;
        if (cutoffMinutes > 0 && nowTotalMinutes > openTotalMinutes + cutoffMinutes) {
          const cutoffHour = Math.floor((openTotalMinutes + cutoffMinutes) / 60);
          const cutoffMin = (openTotalMinutes + cutoffMinutes) % 60;
          const cutoffStr = `${cutoffHour.toString().padStart(2, '0')}:${cutoffMin.toString().padStart(2, '0')}`;
          throw new ForbiddenException(
            `Check-in window has closed. The latest allowed check-in was ${cutoffStr}.`,
          );
        }
      }
    } catch (e) {
      console.error('[AttendanceService] Error during employee resolution:', e);
      throw e;
    }

    // Check if already checked in today
    try {
      const existing = await this.attendanceRepository.findOne({
        where: {
          employeeId: checkInDto.employeeId,
          date: today as any,
        },
      });
      console.log('[AttendanceService] Existing attendance:', !!existing);

      if (existing) {
        throw new BadRequestException('Already checked in today');
      }
    } catch (e) {
      console.error('[AttendanceService] Error checking existing attendance:', e);
      throw e;
    }

    const ist = this.getISTTimeParts();
    const checkInTime = ist.timeString;

    let status = 'present';
    let isLate = false;
    let onApprovedWFH = false;
    let resolvedEmployee: Employee | null = null;
    let targetTime = '10:00';

    try {
      resolvedEmployee = await this.employeeService.findOne(checkInDto.employeeId);
      if (!resolvedEmployee) throw new Error('Employee not found');

      onApprovedWFH = await this.wfhRequestsService.isEmployeeOnWFH(resolvedEmployee.id, today);

      targetTime =
        resolvedEmployee.startTime ||
        resolvedEmployee.checkInTime ||
        resolvedEmployee.company?.openingTime ||
        '10:00';

      if (targetTime) {
        const [targetHour, targetMinute] = targetTime.split(':').map(Number);
        const lateThreshold = 15;
        const targetTotalMinutes = targetHour * 60 + targetMinute + lateThreshold;
        const checkInTotalMinutes = ist.hours * 60 + ist.minutes;

        if (checkInTotalMinutes > targetTotalMinutes) {
          status = 'late';
          isLate = true;
          this.notificationsService.send({
            title: 'Late Check-in',
            message: `You checked in late at ${checkInTime}. Scheduled time: ${targetTime}.`,
            type: 'push',
            recipientFilter: 'custom',
            recipientIds: [resolvedEmployee.userId],
            companyId: resolvedEmployee.companyId,
            metadata: { type: 'attendance', severity: 'warning' },
          }).catch(nErr => console.error('[AttendanceService] Notification error:', nErr));
        } else if (checkInTotalMinutes < targetHour * 60 + targetMinute) {
          status = 'early_checkin';
          this.notificationsService.send({
            title: 'Early Check-in',
            message: `You checked in early at ${checkInTime}. Scheduled time: ${targetTime}.`,
            type: 'push',
            recipientFilter: 'custom',
            recipientIds: [resolvedEmployee.userId],
            companyId: resolvedEmployee.companyId,
            metadata: { type: 'attendance', severity: 'info' },
          }).catch(nErr => console.error('[AttendanceService] Notification error:', nErr));
        }
      }
    } catch (e) {
      console.error('[AttendanceService] Error determining status:', e);
    }

    const finalStatus = onApprovedWFH ? 'wfh' : status;

    const attendance = this.attendanceRepository.create({
      employeeId: checkInDto.employeeId,
      date: today as any,
      checkInTime,
      status: finalStatus,
      location: onApprovedWFH ? 'WFH' : (isWithinOfficeRange ? 'Office' : (checkInDto.location || 'Office')),
      notes: checkInDto.notes,
    });

    console.log(`[AttendanceService] Saving attendance record for employee ${checkInDto.employeeId} with status: ${finalStatus}`);
    try {
      const saved = await this.attendanceRepository.save(attendance);
      console.log('[AttendanceService] Success! ID:', saved.id);

      // Trigger Email Notifications
      const employee = resolvedEmployee || await this.employeeService.findOne(saved.employeeId);
      if (employee?.user?.email) {
        const empName = `${employee.user.firstName} ${employee.user.lastName}`;
        const company = employee.company;
        const companyCtx = {
          companyName: company?.name || 'Your Company',
          companyLogo: company?.logo || '',
          companyAddress: [company?.address, company?.city, company?.country].filter(Boolean).join(', '),
          companyEmail: company?.email || '',
          companyId: company?.id,
        };

        // Send standard check-in FCM push to employee if NOT late (late/early already sent earlier)
        if (!isLate) {
          this.notificationsService.send({
            title: 'Check-In Successful',
            message: `You successfully checked in at ${saved.checkInTime}.`,
            type: 'push',
            recipientFilter: 'custom',
            recipientIds: [employee.userId],
            companyId: company?.id || '',
            metadata: { type: 'attendance', severity: 'success' },
          }).catch(err => console.error('[AttendanceService] FCM Check-In Employee failed:', err));
        }

        // Send check-in email to Employee
        if (company?.enableCheckInEmailAlert !== false) {
          this.mailService.sendCheckInEmail(employee.user.email, {
            employeeName: empName,
            time: saved.checkInTime,
            status: saved.status,
            date: today,
            ...companyCtx,
          }).catch(err => console.error('[AttendanceService] Check-In email failed:', err));
        }

        // Send late warning email if applicable
        if (isLate && (company?.enableLateEmailAlert !== false)) {
          this.mailService.sendLateWarningEmail(employee.user.email, {
            employeeName: empName,
            checkInTime: saved.checkInTime,
            scheduledTime: employee.startTime || employee.checkInTime || company?.openingTime || '',
            date: today,
            ...companyCtx,
          }).catch(err => console.error('[AttendanceService] Late warning email failed:', err));
        }

        // Notify Admins of Check-in (Email + FCM)
        this.getAdminEmails(employee).then(admins => {
          const statusLabel = saved.status === 'late' ? 'Arrived Late' : 'Checked In';

          // Send Email to Admins
          if (company?.enableCheckInEmailAlert !== false) {
            admins.forEach(adminEmail => {
              this.mailService.sendAdminAttendanceAlert(adminEmail, {
                alertTitle: `Employee ${statusLabel}`,
                bannerClass: 'checkin',
                introText: `${empName} has registered a check-in at ${saved.checkInTime} on ${today}.`,
                employeeName: empName,
                date: today,
                timeLabel: 'Check-In Time',
                timeValue: saved.checkInTime,
                scheduledTime: targetTime,
                status: saved.status,
                isLate: saved.status === 'late',
                ...companyCtx,
              }).catch(err => console.error(`[AttendanceService] Admin check-in email alert failed for ${adminEmail}:`, err));
            });
          }

          // Send FCM to Admins
          this.notificationsService.send({
            title: `Employee ${statusLabel}`,
            message: `${empName} has registered a check-in at ${saved.checkInTime}.`,
            type: 'push',
            recipientFilter: 'admin',
            companyId: company?.id || '',
            metadata: { type: 'attendance', severity: saved.status === 'late' ? 'warning' : 'info' },
          }).catch(err => console.error('[AttendanceService] FCM Admin Check-In failed:', err));

        }).catch(err => console.error('[AttendanceService] Admin lookup failed for check-in notification:', err));
      }

      return saved;
    } catch (e) {
      console.error('[AttendanceService] Database save error:', e);
      throw e;
    }
  }

  async bulkCheckIn(employeeIds: string[], notes?: string): Promise<any> {
    const results: {
      success: string[];
      failed: { employeeId: string; error: any }[];
    } = {
      success: [],
      failed: [],
    };

    for (const employeeId of employeeIds) {
      try {
        await this.checkIn({ employeeId, notes, location: 'Bulk Check-in' });
        results.success.push(employeeId);
      } catch (error) {
        results.failed.push({ employeeId, error: error.message });
      }
    }

    return results;
  }

  async checkOut(checkOutDto: CheckOutDto): Promise<Attendance> {
    const attendance = await this.attendanceRepository.findOne({
      where: { id: checkOutDto.attendanceId },
    });

    if (!attendance) {
      throw new NotFoundException('Attendance record not found');
    }

    if (attendance.checkOutTime) {
      throw new BadRequestException('Already checked out');
    }

    // Geofencing Check for Checkout
    const employee = await this.employeeService.findOne(attendance.employeeId);
    const requiresGeofenceCheckout =
      employee?.employeeType === 'office' ||
      (employee?.employeeType === 'hybrid' && !employee.workFromHome);

    if (employee && requiresGeofenceCheckout && checkOutDto.latitude && checkOutDto.longitude) {
      const distance = this.calculateDistance(
        checkOutDto.latitude,
        checkOutDto.longitude,
        this.OFFICE_LAT,
        this.OFFICE_LNG,
      );
      if (distance > this.MAX_DISTANCE_METERS) {
        throw new ForbiddenException(
          `You are ${Math.round(distance)}m away. You must be within ${this.MAX_DISTANCE_METERS}m of the office to check out.`,
        );
      }
    }

    const ist = this.getISTTimeParts();
    const checkOutTime = ist.timeString;

    // Calculate work hours
    if (attendance.checkInTime) {
      const checkIn = new Date(`2000-01-01 ${attendance.checkInTime}`);
      const checkOut = new Date(`2000-01-01 ${checkOutTime}`);
      let workHours = (checkOut.getTime() - checkIn.getTime()) / (1000 * 60 * 60);

      // Deduct 1 hour lunch break if worked over 6 hours
      if (workHours > 6) {
        workHours -= 1;
      }

      attendance.workHours = Math.round(workHours * 100) / 100;

      // Overtime logic
      if (attendance.workHours > 8) {
        attendance.overtime =
          Math.round((attendance.workHours - 8) * 100) / 100;
      }
    }

    attendance.checkOutTime = checkOutTime;

    // Early departure logic
    const targetEndTime = employee?.endTime || '17:00';
    if (targetEndTime) {
      const [endHour, endMinute] = targetEndTime.split(':').map(Number);
      const endTotalMinutes = endHour * 60 + (endMinute || 0);
      const nowTotalMinutes = ist.hours * 60 + ist.minutes;

      if (nowTotalMinutes < endTotalMinutes) {
        if (attendance.status === 'present') {
          attendance.status = 'early_departure';
        }
      }
    }

    if (checkOutDto.notes) {
      attendance.notes = checkOutDto.notes;
    }

    const saved = await this.attendanceRepository.save(attendance);

    // Trigger Email Notification
    if (employee?.user?.email) {
      const co = employee.company;
      const empName = `${employee.user.firstName} ${employee.user.lastName}`;
      const companyCtx = {
        companyName: co?.name || 'Your Company',
        companyLogo: co?.logo || '',
        companyAddress: [co?.address, co?.city, co?.country].filter(Boolean).join(', '),
        companyEmail: co?.email || '',
        companyId: co?.id,
      };

      const formattedTime = this.formatTo12Hour(saved.checkOutTime);
      const formattedCheckInTime = this.formatTo12Hour(saved.checkInTime);
      if (co?.enableCheckOutEmailAlert !== false) {
        this.mailService.sendCheckOutEmail(employee.user.email, {
          employeeName: empName,
          checkInTime: formattedCheckInTime,
          time: saved.checkOutTime,
          date: saved.date as any,
          workHours: saved.workHours || 0,
          overtime: saved.overtime || 0,
          ...companyCtx,
        }).catch(err => console.error('[AttendanceService] Check-out email failed:', err));
      }

      // Add FCM for Employee Checkout
      this.notificationsService.send({
        title: 'Check-Out Successful',
        message: `You successfully checked out at ${formattedTime}. Daily total: ${saved.workHours || 0} hours.`,
        type: 'push',
        recipientFilter: 'custom',
        recipientIds: [employee.userId],
        companyId: co?.id || '',
        metadata: { type: 'attendance', severity: 'info' },
      }).catch(err => console.error('[AttendanceService] FCM Check-Out Employee failed:', err));

      // Notify Admins of Check-out
      this.getAdminEmails(employee)
        .then(admins => {
          if (co?.enableCheckOutEmailAlert !== false) {
            admins.forEach(adminEmail => {
              const formattedTime = this.formatTo12Hour(saved.checkOutTime);
              const formattedCheckInTime = this.formatTo12Hour(saved.checkInTime);
              this.mailService.sendAdminAttendanceAlert(adminEmail, {
                alertTitle: 'Employee Checked Out',
                bannerClass: 'checkout',
                introText: `${empName} checked in at ${formattedCheckInTime} and checked out at ${formattedTime} on ${saved.date}. Daily total: ${saved.workHours || 0} hours worked.`,
                employeeName: empName,
                date: saved.date as any,
                timeLabel: 'Check-Out Time',
                timeValue: saved.checkOutTime,
                status: saved.status,
                isLate: false,
                ...companyCtx,
              }).catch(err => console.error(`[AttendanceService] Admin check-out email alert failed for ${adminEmail}:`, err));
            });
          }

          // Add FCM for Admin Checkout
          this.notificationsService.send({
            title: 'Employee Checked Out',
            message: `${empName} has checked out at ${formattedTime}. Daily total: ${saved.workHours || 0} hours.`,
            type: 'push',
            recipientFilter: 'admin',
            companyId: co?.id || '',
            metadata: { type: 'attendance', severity: 'info' },
          }).catch(err => console.error('[AttendanceService] FCM Admin Check-Out failed:', err));
        })
        .catch(err => console.error('[AttendanceService] Admin lookup failed for check-out notification:', err));
    }

    return saved;
  }

  async create(createAttendanceDto: CreateAttendanceDto): Promise<Attendance> {
    const attendance = this.attendanceRepository.create(createAttendanceDto);

    if (attendance.checkInTime && attendance.checkOutTime) {
      const checkIn = new Date(`2000-01-01 ${attendance.checkInTime}`);
      const checkOut = new Date(`2000-01-01 ${attendance.checkOutTime}`);
      let workHours = (checkOut.getTime() - checkIn.getTime()) / (1000 * 60 * 60);

      if (workHours > 6) {
        workHours -= 1;
      }

      attendance.workHours = Math.round(workHours * 100) / 100;
    }

    return this.attendanceRepository.save(attendance);
  }

  // Present-count per day in one grouped query — for dashboard charts.
  // Returns a map of 'YYYY-MM-DD' -> count.
  async countByDate(
    companyId: string,
    startDate: string,
    endDate: string,
  ): Promise<Record<string, number>> {
    const rows: { date: string; count: string }[] = await this.attendanceRepository
      .createQueryBuilder('attendance')
      .innerJoin('attendance.employee', 'employee')
      .select('attendance.date', 'date')
      .addSelect('COUNT(*)', 'count')
      .where('employee.companyId = :companyId', { companyId })
      .andWhere('attendance.date BETWEEN :startDate AND :endDate', { startDate, endDate })
      .groupBy('attendance.date')
      .getRawMany();

    const counts: Record<string, number> = {};
    for (const row of rows) {
      const key = String(row.date).slice(0, 10);
      counts[key] = parseInt(row.count, 10);
    }
    return counts;
  }

  async findAll(filters?: any): Promise<Attendance[]> {
    const query = this.attendanceRepository
      .createQueryBuilder('attendance')
      .leftJoinAndSelect('attendance.employee', 'employee')
      .leftJoinAndSelect('employee.user', 'user')
      .leftJoinAndSelect('employee.company', 'company');

    if (filters?.companyId) {
      query.andWhere('employee.companyId = :companyId', {
        companyId: filters.companyId,
      });
    }

    if (filters?.employeeId || filters?.userId) {
      let targetEmployeeId = filters.employeeId || filters.userId;
      const employee = await this.employeeService.findByUserId(targetEmployeeId);
      if (employee) {
        targetEmployeeId = employee.id;
      }
      query.andWhere('attendance.employeeId = :employeeId', {
        employeeId: targetEmployeeId,
      });
    }

    if (filters?.startDate && filters?.endDate) {
      query.andWhere('attendance.date BETWEEN :startDate AND :endDate', {
        startDate: filters.startDate,
        endDate: filters.endDate,
      });
    }

    if (filters?.status) {
      query.andWhere('attendance.status = :status', { status: filters.status });
    }

    query.orderBy('attendance.date', 'DESC');

    return query.getMany();
  }

  async findOne(id: string): Promise<Attendance | null> {
    return this.attendanceRepository.findOne({
      where: { id },
      relations: ['employee', 'employee.user'],
    });
  }

  /**
   * A gap-free day-by-day attendance timeline for one employee.
   *
   * `findAll` only returns days that produced an attendance row, so weekends,
   * leave and plain absences silently vanish from profile screens. This walks
   * every calendar date in the window instead and classifies it by merging the
   * attendance rows with approved leave and WFH requests, so the caller can
   * render — and highlight — Sundays, leave and remote days without guessing.
   */
  async getEmployeeTimeline(filters: {
    employeeId: string;
    startDate?: string;
    endDate?: string;
  }): Promise<any> {
    let employee = await this.employeeService.findOne(filters.employeeId);
    if (!employee) {
      employee = await this.employeeService.findByUserId(filters.employeeId);
    }
    if (!employee) {
      throw new NotFoundException('Employee not found');
    }

    const endDate = filters.endDate || this.getISTDateString();
    // Default window is 60 days, but never earlier than the day they joined.
    let startDate = filters.startDate || addDays(endDate, -59);
    const hireDate = employee.hireDate ? toDateString(employee.hireDate) : null;
    if (hireDate && hireDate > startDate) startDate = hireDate;

    const [records, leaves, wfhRequests] = await Promise.all([
      this.attendanceRepository.find({
        where: { employeeId: employee.id, date: Between(startDate as any, endDate as any) },
      }),
      this.leavesService.findForEmployeeInRange(employee.id, startDate, endDate),
      this.wfhRequestsService.findForEmployeeInRange(employee.id, startDate, endDate),
    ]);

    const byDate = new Map<string, Attendance>();
    for (const record of records) {
      byDate.set(toDateString(record.date), record);
    }

    // Leave status is written as 'APPROVED' by updateStatus but the entity
    // default is lowercase 'pending', so both casings exist in the table.
    const isApproved = (status: string) => String(status).toUpperCase() === 'APPROVED';
    const approvedLeaves = leaves.filter((l) => isApproved(l.status));
    const isRejected = (status: string) => String(status).toUpperCase() === 'REJECTED';
    const rejectedLeaves = leaves.filter((l) => isRejected(l.status));
    const approvedWfh = wfhRequests.filter((w) => isApproved(w.status));


    const company = employee.company;
    const saturdayRule = company?.saturdayRule || 'second_saturday_half_day';
    const holidays: Array<{ id: string; name: string; date: string; type: 'full' | 'half'; description?: string }> =
      Array.isArray(company?.holidays) ? company.holidays : [];

    let companyWorkingDays = company?.workingDays;
    if (typeof companyWorkingDays === 'string') {
      try { companyWorkingDays = JSON.parse(companyWorkingDays); } catch (e) {}
    }
    const workingDaysList = (Array.isArray(companyWorkingDays) && companyWorkingDays.length > 0
      ? companyWorkingDays
      : ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'])
      .map((d: any) => String(d).toLowerCase());

    const getSaturdayOccurrence = (dateStr: string): number => {
      const dayOfMonth = parseInt(dateStr.split('-')[2], 10);
      return Math.ceil(dayOfMonth / 7);
    };

    const resolveSaturdayPolicy = (occurrence: number, rule: string): 'working' | 'half_day' | 'off' => {
      switch (rule) {
        case 'all_off': return 'off';
        case 'all_half_day': return 'half_day';
        case 'all_working': return 'working';
        case 'second_saturday_half_day': return occurrence === 2 ? 'half_day' : 'working';
        case 'second_saturday_off': return occurrence === 2 ? 'off' : 'working';
        case 'second_fourth_saturday_off': return (occurrence === 2 || occurrence === 4) ? 'off' : 'working';
        case 'second_fourth_saturday_half_day': return (occurrence === 2 || occurrence === 4) ? 'half_day' : 'working';
        default: return occurrence === 2 ? 'half_day' : 'working';
      }
    };

    const today = this.getISTDateString();
    const days: any[] = [];

    for (let date = endDate; date >= startDate; date = addDays(date, -1)) {
      const weekday = new Date(`${date}T00:00:00`).getDay();
      const record = byDate.get(date) || null;
      const leave = approvedLeaves.find(
        (l) => toDateString(l.startDate) <= date && toDateString(l.endDate) >= date,
      );
      const rejectedLeave = rejectedLeaves.find(
        (l) => toDateString(l.startDate) <= date && toDateString(l.endDate) >= date,
      );
      const wfhRequest = approvedWfh.find(
        (w) => toDateString(w.startDate) <= date && toDateString(w.endDate) >= date,
      );

      // Check Company Holiday
      const holiday = holidays.find((h) => h.date === date) || null;

      // Check Saturday rule
      const isSaturday = weekday === 6;
      let saturdayPolicy: 'working' | 'half_day' | 'off' = 'working';
      let saturdayIndex = 0;
      if (isSaturday) {
        saturdayIndex = getSaturdayOccurrence(date);
        saturdayPolicy = resolveSaturdayPolicy(saturdayIndex, saturdayRule);
      }

      const isSunday = weekday === 0;
      const fullDayName = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][weekday];
      const isScheduledWorkingDay = workingDaysList.includes(fullDayName);
      
      const isWeekend = isSunday || (!isScheduledWorkingDay && !isSaturday) || (isSaturday && saturdayPolicy === 'off');
      const isFuture = date > today;

      // Detect if employee punched in on a past day but never punched out (unclosed punch)
      const isMissingCheckout = Boolean(
        record && record.checkInTime && !record.checkOutTime && date < today && !record.lateDeductionWaived
      );

      // Precedence: a real punch beats everything, then leave, then holiday, then saturday half day, then weekend.
      let type: string;
      if (record) {
        if (record.status === 'half-day') {
          type = 'half-day';
        } else if (isMissingCheckout) {
          type = 'half-day';
        } else if (isSaturday && saturdayPolicy === 'half_day' && !record.lateDeductionWaived) {
          type = 'half-day';
        } else {
          type = record.status;
        }
      } else if (leave) {
        type = 'leave';
      } else if (holiday) {
        type = holiday.type === 'half' ? 'holiday_half' : 'holiday';
      } else if (isSaturday && saturdayPolicy === 'half_day') {
        type = 'half-day';
      } else if (isWeekend) {
        type = 'weekend';
      } else if (isFuture) {
        type = 'upcoming';
      } else {
        type = 'absent';
      }

      const workMode = this.resolveWorkMode(record, employee, wfhRequest);
      const isWfhDay = workMode.type === 'wfh';

      days.push({
        workMode,
        date,
        weekday,
        weekdayName: WEEKDAY_NAMES[weekday],
        isWeekend,
        isFuture,
        isToday: date === today,
        type,
        checkInTime: record?.checkInTime || null,
        checkOutTime: record?.checkOutTime || null,
        isMissingCheckout,
        workHours: record?.workHours != null ? Number(record.workHours) : null,
        overtime: record?.overtime != null ? Number(record.overtime) : null,
        location: record?.location || null,
        notes: record?.notes || null,
        attendanceId: record?.id || null,
        lateDeductionWaived: Boolean(record?.lateDeductionWaived),
        lateDeductionWaivedBy: record?.lateDeductionWaivedBy || null,
        lateDeductionWaivedReason: record?.lateDeductionWaivedReason || null,
        isLate: type === 'late',
        holiday: holiday ? {
          id: holiday.id,
          name: holiday.name,
          type: holiday.type,
          description: holiday.description,
        } : null,
        saturdayInfo: isSaturday ? {
          occurrence: saturdayIndex,
          policy: saturdayPolicy,
          isSecondSaturday: saturdayIndex === 2,
        } : null,
        policyLabel: holiday
          ? `Holiday: ${holiday.name}`
          : (isSaturday && saturdayPolicy === 'half_day')
          ? `${saturdayIndex === 2 ? '2nd Saturday' : 'Saturday'} (Half Day)`
          : (rejectedLeave && !record)
          ? 'Absent (Leave Rejected: 2 Days Salary Deduction)'
          : isMissingCheckout
          ? 'Half Day (No Check-out)'
          : null,
        isWfh: isWfhDay,
        wfh: wfhRequest
          ? {
              id: wfhRequest.id,
              reason: wfhRequest.reason,
              startDate: toDateString(wfhRequest.startDate),
              endDate: toDateString(wfhRequest.endDate),
              adminComment: wfhRequest.adminComment || null,
              source: 'request',
            }
          : isWfhDay
            ? { source: employee.employeeType === 'remote' ? 'contract' : 'logged' }
            : null,
        leave: leave
          ? {
              id: leave.id,
              type: leave.type,
              reason: leave.reason,
              startDate: toDateString(leave.startDate),
              endDate: toDateString(leave.endDate),
              adminComment: leave.adminComment || null,
            }
          : null,
        isLeaveRejected: Boolean(rejectedLeave),
        rejectedLeave: rejectedLeave
          ? {
              id: rejectedLeave.id,
              type: rejectedLeave.type,
              reason: rejectedLeave.reason,
              startDate: toDateString(rejectedLeave.startDate),
              endDate: toDateString(rejectedLeave.endDate),
              adminComment: rejectedLeave.adminComment || 'Deduct two days of salary',
              reviewedByName: (rejectedLeave as any).reviewedByName || 'Admin',
              deductDays: Number((rejectedLeave as any).deductDays) || 2,
            }
          : null,
      });
    }

    const workingDays = days.filter((d) => !d.isWeekend && !d.isFuture && d.type !== 'holiday');
    const summary = {
      rangeStart: startDate,
      rangeEnd: endDate,
      totalDays: days.length,
      workingDays: workingDays.length,
      present: days.filter((d) => ['present', 'late', 'early_departure', 'early_checkin', 'wfh'].includes(d.type)).length,
      late: days.filter((d) => d.type === 'late').length,
      lateWaived: days.filter((d) => d.type === 'late' && d.lateDeductionWaived).length,
      lateDeducted: days.filter((d) => d.type === 'late' && !d.lateDeductionWaived).length,
      wfh: days.filter((d) => d.isWfh).length,
      // Punched in outside the geofence with no WFH approval behind it.
      offsite: days.filter((d) => d.workMode?.type === 'offsite').length,
      // Leave and absence are counted over working days only — a leave range
      // that spans a Sunday shouldn't inflate the days-off tally.
      leave: workingDays.filter((d) => d.type === 'leave').length,
      holidays: days.filter((d) => d.type === 'holiday' || d.type === 'holiday_half').length,
      absent: workingDays.filter((d) => d.type === 'absent').length,
      weekends: days.filter((d) => d.isWeekend).length,
      totalHours:
        Math.round(days.reduce((sum, d) => sum + (d.workHours || 0), 0) * 100) / 100,
      overtimeHours:
        Math.round(days.reduce((sum, d) => sum + (d.overtime || 0), 0) * 100) / 100,
    };

    return {
      employee: {
        id: employee.id,
        name: employee.user
          ? `${employee.user.firstName || ''} ${employee.user.lastName || ''}`.trim()
          : null,
        employeeType: employee.employeeType,
        workFromHome: Boolean(employee.workFromHome),
        startTime: employee.startTime || employee.checkInTime || null,
        endTime: employee.endTime || null,
        hireDate: hireDate,
      },
      wfhPolicy: this.describeWfhPolicy(employee, approvedWfh, summary.wfh),
      wfhRequests: approvedWfh.map((w) => ({
        id: w.id,
        startDate: toDateString(w.startDate),
        endDate: toDateString(w.endDate),
        reason: w.reason,
        adminComment: w.adminComment || null,
        days: daysBetween(toDateString(w.startDate), toDateString(w.endDate)),
      })),
      summary,
      days,
    };
  }

  /**
   * Works out where a day was actually worked from.
   *
   * `location` is not a reliable label: across existing rows it holds 'Office',
   * a reverse-geocoded street address, a raw "lat, lng" pair, or placeholder
   * junk like 'Fetching address...'. Rather than print that back at the user,
   * coordinates are measured against the office geofence and combined with the
   * WFH evidence (punch status, approved request, contract type).
   *
   * Note the deliberate gap between 'wfh' and 'offsite': a check-in far from
   * the office is only labelled work-from-home when something actually says so.
   * Otherwise it is reported as off-site with the distance, which is the honest
   * reading and also the one worth reviewing.
   */
  private resolveWorkMode(
    record: Attendance | null,
    employee: Employee,
    wfhRequest: any,
  ): any {
    if (!record) {
      // No punch: an approved request still tells us the day was granted WFH.
      return wfhRequest
        ? { type: 'wfh', label: 'WFH', detail: 'Approved work from home', basis: 'request' }
        : { type: 'none', label: null, detail: null, basis: null };
    }

    const raw = (record.location || '').trim();
    const coordinates = raw.match(/^(-?\d+\.?\d*)\s*,\s*(-?\d+\.?\d*)$/);
    let distanceMeters: number | null = null;

    if (coordinates) {
      distanceMeters = Math.round(
        this.calculateDistance(
          parseFloat(coordinates[1]),
          parseFloat(coordinates[2]),
          this.OFFICE_LAT,
          this.OFFICE_LNG,
        ),
      );
    }

    const atOffice =
      raw.toLowerCase() === 'office' ||
      (distanceMeters !== null && distanceMeters <= this.MAX_DISTANCE_METERS);

    const away =
      distanceMeters === null
        ? null
        : distanceMeters >= 1000
          ? `${Math.round(distanceMeters / 1000)} km from office`
          : `${distanceMeters} m from office`;

    // The day was explicitly punched as work-from-home.
    if (record.status === 'wfh' || raw === 'WFH') {
      return { type: 'wfh', label: 'WFH', detail: 'Checked in as work from home', basis: 'logged', distanceMeters };
    }

    // Checking in from the office overrides any standing WFH arrangement —
    // "WFH enabled" means they *may* work from home, not that they always do.
    if (atOffice) {
      return { type: 'office', label: 'Office', detail: 'Checked in at the office', basis: 'geofence', distanceMeters };
    }

    if (wfhRequest) {
      return {
        type: 'wfh',
        label: 'WFH',
        detail: `Approved work from home${away ? ` — checked in ${away}` : ''}`,
        basis: 'request',
        distanceMeters,
      };
    }

    // Away from the office and the profile permits it: remote by contract, or
    // the work-from-home toggle is on. This is the hybrid case.
    if (employee.employeeType === 'remote' || employee.workFromHome) {
      return {
        type: 'wfh',
        label: 'WFH',
        detail:
          employee.employeeType === 'remote'
            ? `Fully remote employee${away ? ` — checked in ${away}` : ''}`
            : `Work from home is enabled on this profile${away ? ` — checked in ${away}` : ''}`,
        basis: employee.employeeType === 'remote' ? 'contract' : 'profile',
        distanceMeters,
      };
    }

    // Away from the office with nothing authorising it. Reported as off-site
    // rather than WFH — the distinction is the point of the column.
    if (distanceMeters !== null) {
      return {
        type: 'offsite',
        label: 'Off-site',
        detail: `Checked in ${away} — no work-from-home approval on record`,
        basis: 'geofence',
        distanceMeters,
      };
    }

    // A human-readable place name we can't measure — show it as-is.
    const isPlaceholder = !raw || /^(fetching|address not found)/i.test(raw);
    return {
      type: isPlaceholder ? 'unknown' : 'offsite',
      label: isPlaceholder ? 'Unknown' : raw,
      detail: isPlaceholder ? 'Location was not captured at check-in' : `Checked in from ${raw}`,
      basis: 'address',
      distanceMeters: null,
    };
  }

  /**
   * Answers "is this person always remote, or was it granted for specific
   * days?" — the distinction the profile screens need to label WFH correctly.
   */
  private describeWfhPolicy(
    employee: Employee,
    approvedWfh: any[],
    wfhDaysLogged: number,
  ) {
    const type = employee.employeeType;
    const flagged = Boolean(employee.workFromHome);

    let mode: 'permanent' | 'hybrid' | 'occasional' | 'office';
    let label: string;
    let description: string;

    if (type === 'remote') {
      mode = 'permanent';
      label = 'Fully remote';
      description = 'Works from home permanently — no office geofence applies.';
    } else if (flagged) {
      mode = 'hybrid';
      label = 'Hybrid (WFH enabled)';
      description =
        'Work from home is enabled on this profile, so check-in is allowed from anywhere.';
    } else if (approvedWfh.length > 0) {
      mode = 'occasional';
      label = 'Occasional WFH';
      description = `Works from the office, with ${approvedWfh.length} approved work-from-home request${approvedWfh.length === 1 ? '' : 's'} in this period.`;
    } else {
      mode = 'office';
      label = 'Office based';
      description = 'Checks in from the office; no work-from-home arrangement.';
    }

    return {
      mode,
      label,
      description,
      isAlwaysWfh: mode === 'permanent' || mode === 'hybrid',
      employeeType: type,
      workFromHomeEnabled: flagged,
      approvedRequestCount: approvedWfh.length,
      wfhDaysLogged,
    };
  }

  async getTodayAttendance(employeeId: string): Promise<Attendance | null> {
    const today = this.getISTDateString();

    // First attempt with what we got
    let attendance = await this.attendanceRepository.findOne({
      where: {
        employeeId,
        date: today as any,
      },
    });

    // If not found, check if employeeId is actually a userId
    if (!attendance) {
      const employee = await this.employeeService.findByUserId(employeeId);
      if (employee) {
        attendance = await this.attendanceRepository.findOne({
          where: {
            employeeId: employee.id,
            date: today as any,
          },
        });
      }
    }

    return attendance;
  }

  async getAnalytics(filters?: any): Promise<any> {
    const { startDate, endDate, companyId, departmentId } = filters;

    const query = this.attendanceRepository
      .createQueryBuilder('attendance')
      .leftJoinAndSelect('attendance.employee', 'employee')
      .leftJoinAndSelect('employee.user', 'user')
      .leftJoinAndSelect('employee.department', 'department');

    if (companyId) {
      query.andWhere('employee.companyId = :companyId', { companyId });
    }

    if (departmentId && departmentId !== 'all') {
      query.andWhere('employee.departmentId = :departmentId', { departmentId });
    }

    if (startDate && endDate) {
      query.andWhere('attendance.date BETWEEN :startDate AND :endDate', {
        startDate,
        endDate,
      });
    }

    const records = await query.getMany();
    const totalEmployees = await this.employeeService.findAll({ companyId });
    const employeeCount = totalEmployees.length || 1;

    // Calculate Metrics
    const presentCount = records.length;
    const lateCount = records.filter(r => r.status === 'late').length;
    const totalOvertime = records.reduce((sum, r) => sum + (r.overtime || 0), 0);
    const totalWorkHours = records.reduce((sum, r) => sum + (r.workHours || 0), 0);

    // Assuming startDate/endDate covers a period of X working days
    const start = new Date(startDate || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000));
    const end = new Date(endDate || new Date());
    const workingDays = Math.ceil((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)) || 1;
    const totalPossibleManDays = employeeCount * workingDays;

    const attendanceRate = Math.min(100, Math.round((presentCount / totalPossibleManDays) * 100));
    const punctualityScore = presentCount > 0 ? Math.round(((presentCount - lateCount) / presentCount) * 100) : 100;
    const absenteeismRate = 100 - attendanceRate;

    // Trends (Daily)
    const trendMap = new Map();
    records.forEach(r => {
      const date = r.date.toString();
      if (!trendMap.has(date)) {
        trendMap.set(date, { attendance: 0, late: 0, count: 0 });
      }
      const data = trendMap.get(date);
      data.count++;
      if (r.status === 'late') data.late++;
    });

    const trends = Array.from(trendMap.entries()).map(([date, data]) => ({
      date,
      attendance: Math.round((data.count / employeeCount) * 100),
      punctuality: Math.round(((data.count - data.late) / data.count) * 100),
      productivity: Math.round(Math.random() * 20 + 75), // Mock productivity for now
    })).sort((a, b) => a.date.localeCompare(b.date));

    // Department Stats
    const deptMap = new Map();
    records.forEach(r => {
      const deptName = r.employee?.department?.name || 'Unassigned';
      if (!deptMap.has(deptName)) {
        deptMap.set(deptName, { present: 0, late: 0, totalHours: 0 });
      }
      const data = deptMap.get(deptName);
      data.present++;
      if (r.status === 'late') data.late++;
      data.totalHours += (r.workHours || 0);
    });

    const departmentStats = Array.from(deptMap.entries()).map(([name, data]) => ({
      name,
      attendance: Math.round((data.present / (workingDays * (totalEmployees.filter(e => e.department?.name === name).length || 1))) * 100),
      punctuality: Math.round(((data.present - data.late) / data.present) * 100),
      employees: totalEmployees.filter(e => e.department?.name === name).length,
    }));

    return {
      attendanceRate,
      punctualityScore,
      absenteeismRate,
      overtimeHours: Math.round(totalOvertime),
      trends,
      departmentStats,
      complianceRate: 98.5, // Logic for policy compliance can be added later
      atRiskCount: lateCount > 5 ? Math.floor(lateCount / 2) : 2, // Simple logic
      improvementRate: 2.4,
    };
  }

  async update(id: string, data: any): Promise<Attendance> {
    const attendance = await this.attendanceRepository.findOne({
      where: { id },
      relations: ['employee'],
    });

    if (!attendance) {
      throw new NotFoundException('Attendance record not found');
    }

    // Detect changes for audit log
    const changes: string[] = [];
    if (data.checkInTime && data.checkInTime !== attendance.checkInTime) {
      changes.push(`In: ${attendance.checkInTime || 'N/A'} → ${data.checkInTime}`);
    }
    if (data.checkOutTime && data.checkOutTime !== attendance.checkOutTime) {
      changes.push(`Out: ${attendance.checkOutTime || 'N/A'} → ${data.checkOutTime}`);
    }
    if (data.status && data.status !== attendance.status) {
      changes.push(`Status: ${attendance.status} → ${data.status}`);
    }

    // Update fields
    if (data.checkInTime) attendance.checkInTime = data.checkInTime;
    if (data.checkOutTime) attendance.checkOutTime = data.checkOutTime;
    if (data.status) attendance.status = data.status;
    if (data.lateDeductionWaived !== undefined) {
      attendance.lateDeductionWaived = Boolean(data.lateDeductionWaived);
    }
    if (data.lateDeductionWaivedBy !== undefined) {
      attendance.lateDeductionWaivedBy = data.lateDeductionWaivedBy;
    }
    if (data.lateDeductionWaivedReason !== undefined) {
      attendance.lateDeductionWaivedReason = data.lateDeductionWaivedReason;
    }

    // Handle notes (optional)
    if (data.notes) {
      const now = new Date();
      const options: Intl.DateTimeFormatOptions = {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
        timeZone: 'Asia/Kolkata',
      };
      const timestamp = new Intl.DateTimeFormat('en-IN', options).format(now);
      const changeSummary = changes.length > 0 ? ` [${changes.join(', ')}]` : '';
      const editNote = `[Edited on ${timestamp}]${changeSummary}: ${data.notes}`;
      attendance.notes = attendance.notes ? `${attendance.notes} | ${editNote}` : editNote;
    }

    // Enforce note for check‑in changes
    if (data.checkInTime && !data.notes) {
      throw new BadRequestException('A note explaining the reason for change is required.');
    }

    // Recalculate work hours if times exist
    if (attendance.checkInTime && attendance.checkOutTime) {
      const checkIn = new Date(`2000-01-01 ${attendance.checkInTime}`);
      const checkOut = new Date(`2000-01-01 ${attendance.checkOutTime}`);

      // Handle case where checkout is after midnight (next day)
      let diff = checkOut.getTime() - checkIn.getTime();
      if (diff < 0) {
        // Assume checkout is next day
        diff += 24 * 60 * 60 * 1000;
      }

      let workHours = diff / (1000 * 60 * 60);
      if (workHours > 6) {
        workHours -= 1;
      }
      attendance.workHours = Math.round(workHours * 100) / 100;

      // Overtime logic (standard 8-hour workday)
      if (attendance.workHours > 8) {
        attendance.overtime = Math.round((attendance.workHours - 8) * 100) / 100;
      } else {
        attendance.overtime = 0;
      }
    }

    return this.attendanceRepository.save(attendance);
  }

  async revoke(employeeId: string): Promise<{ message: string }> {
    const today = this.getISTDateString();

    // Resolve employee first (handles userId vs employeeId)
    let emp = await this.employeeService.findOne(employeeId);
    if (!emp) {
      emp = await this.employeeService.findByUserId(employeeId);
    }

    if (!emp) {
      throw new NotFoundException('Employee not found');
    }

    const attendance = await this.attendanceRepository.findOne({
      where: {
        employeeId: emp.id,
        date: today as any,
      },
    });

    if (!attendance) {
      throw new NotFoundException('No attendance record found for today to revoke.');
    }

    await this.attendanceRepository.remove(attendance);

    return { message: 'Attendance record revoked successfully. You can now check in again.' };
  }
  async toggleLateDeductionWaived(
    id: string,
    waived: boolean,
    adminName: string,
    reason?: string,
  ): Promise<Attendance> {
    const attendance = await this.attendanceRepository.findOne({ where: { id } });
    if (!attendance) {
      throw new NotFoundException('Attendance record not found');
    }
    attendance.lateDeductionWaived = waived;
    attendance.lateDeductionWaivedBy = waived ? adminName : null;
    attendance.lateDeductionWaivedReason = waived ? (reason || 'Waived by Admin') : null;
    return this.attendanceRepository.save(attendance);
  }

  async waiveLateByDate(
    employeeId: string,
    date: string,
    waived: boolean,
    adminName: string,
    reason?: string,
  ): Promise<Attendance> {
    const attendance = await this.attendanceRepository.findOne({
      where: { employeeId, date: date as any },
    });
    if (!attendance) {
      throw new NotFoundException('Attendance record not found for this date');
    }
    attendance.lateDeductionWaived = waived;
    attendance.lateDeductionWaivedBy = waived ? adminName : null;
    attendance.lateDeductionWaivedReason = waived ? (reason || 'Waived by Admin') : null;
    return this.attendanceRepository.save(attendance);
  }

  async adminSaveDay(
    data: {
      employeeId: string;
      date: string;
      status?: string;
      checkInTime?: string | null;
      checkOutTime?: string | null;
      notes?: string;
      lateDeductionWaived?: boolean;
      deleteRecord?: boolean;
    },
    adminName: string,
  ): Promise<Attendance | { success: boolean; message: string }> {
    // 1. Resolve employee (support both employeeId and userId)
    let employee = await this.employeeService.findOne(data.employeeId);
    if (!employee) {
      employee = await this.employeeService.findByUserId(data.employeeId);
    }
    if (!employee) {
      throw new NotFoundException('Employee not found');
    }

    const dateStr = String(data.date).slice(0, 10);
    let attendance = await this.attendanceRepository.findOne({
      where: { employeeId: employee.id, date: dateStr as any },
      relations: ['employee'],
    });

    if (data.deleteRecord) {
      if (attendance) {
        await this.attendanceRepository.remove(attendance);
      }
      return { success: true, message: 'Attendance record cleared' };
    }

    const formatTime = (t: string | null | undefined): string | null => {
      if (!t || String(t).trim() === '' || String(t).trim() === '--') return null;
      const clean = String(t).trim();
      if (clean.length === 5) return `${clean}:00`;
      return clean;
    };

    const formattedCheckIn = formatTime(data.checkInTime);
    const formattedCheckOut = formatTime(data.checkOutTime);

    const recordToSave: Attendance = attendance || new Attendance();

    if (!attendance) {
      recordToSave.employee = employee;
      recordToSave.employeeId = employee.id;
      recordToSave.date = dateStr as any;
      recordToSave.status = data.status || 'present';
      recordToSave.checkInTime = formattedCheckIn as any;
      recordToSave.checkOutTime = formattedCheckOut as any;
      recordToSave.lateDeductionWaived = Boolean(data.lateDeductionWaived);
      recordToSave.lateDeductionWaivedBy = data.lateDeductionWaived ? adminName : null;
      recordToSave.lateDeductionWaivedReason = data.lateDeductionWaived ? (data.notes || 'Admin manual entry') : null;
      recordToSave.notes = data.notes ? `[Added by ${adminName}]: ${data.notes}` : `[Manual entry by ${adminName}]`;
    } else {
      if (data.status) recordToSave.status = data.status;
      recordToSave.checkInTime = formattedCheckIn as any;
      recordToSave.checkOutTime = formattedCheckOut as any;
      if (data.lateDeductionWaived !== undefined) {
        recordToSave.lateDeductionWaived = Boolean(data.lateDeductionWaived);
        recordToSave.lateDeductionWaivedBy = data.lateDeductionWaived ? adminName : null;
        recordToSave.lateDeductionWaivedReason = data.lateDeductionWaived ? (data.notes || 'Waived by Admin') : null;
      }
      const nowFormatted = new Intl.DateTimeFormat('en-IN', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
        timeZone: 'Asia/Kolkata',
      }).format(new Date());
      const editNote = `[Edited by ${adminName} on ${nowFormatted}]: ${data.notes || 'Status/times adjusted'}`;
      recordToSave.notes = recordToSave.notes ? `${recordToSave.notes} | ${editNote}` : editNote;
    }

    // Calculate work hours if both times are present
    if (recordToSave.checkInTime && recordToSave.checkOutTime) {
      const inDate = new Date(`2000-01-01 ${recordToSave.checkInTime}`);
      const outDate = new Date(`2000-01-01 ${recordToSave.checkOutTime}`);
      let diff = outDate.getTime() - inDate.getTime();
      if (diff < 0) diff += 24 * 60 * 60 * 1000;
      let workHours = diff / (1000 * 60 * 60);
      if (workHours > 6) workHours -= 1;
      recordToSave.workHours = Math.round(workHours * 100) / 100;
      recordToSave.overtime = recordToSave.workHours > 8 ? Math.round((recordToSave.workHours - 8) * 100) / 100 : 0;
    } else {
      recordToSave.workHours = 0;
      recordToSave.overtime = 0;
    }

    return this.attendanceRepository.save(recordToSave);
  }

  private formatTo12Hour(time24: string): string {
    if (!time24) return '';
    const [hourStr, minute] = time24.split(':');
    const hour = parseInt(hourStr, 10);
    const hour12 = hour % 12 === 0 ? 12 : hour % 12;
    const suffix = hour >= 12 ? 'PM' : 'AM';
    return `${hour12}:${minute} ${suffix}`;
  }

}

