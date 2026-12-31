import {
  Injectable,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, Between, In, IsNull } from 'typeorm';
import { Attendance } from './attendance.entity';
import { AttendanceOuting, isOfficialOutingReason } from './attendance-outing.entity';
import { Shift, ShiftRosterEntry } from '../hr/hr.entities';
import {
  CheckInDto,
  CheckOutDto,
  CreateAttendanceDto,
  StepOutDto,
  StepInDto,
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

/** Minutes from `from` to `to` ('HH:mm[:ss]'), wrapping past midnight. */
function minutesBetween(from: string, to: string): number {
  const toMinutes = (t: string) => {
    const [h, m, sec] = String(t).split(':').map(Number);
    return h * 60 + (m || 0) + (sec || 0) / 60;
  };
  let diff = toMinutes(to) - toMinutes(from);
  if (diff < 0) diff += 24 * 60;
  return Math.round(diff);
}

/**
 * The single work-hours rule: gross time between check-in and check-out,
 * minus the automatic 1-hour lunch on days over 6 hours, minus time spent
 * out for personal reasons. Overtime is anything over 8 hours.
 */
export function computeWorkHours(
  checkInTime: string,
  checkOutTime: string,
  personalAwayMinutes = 0,
): { workHours: number; overtime: number } {
  let hours = minutesBetween(checkInTime, checkOutTime) / 60;
  if (hours > 6) hours -= 1;
  hours = Math.max(0, hours - (personalAwayMinutes || 0) / 60);
  const workHours = Math.round(hours * 100) / 100;
  const overtime = workHours > 8 ? Math.round((workHours - 8) * 100) / 100 : 0;
  return { workHours, overtime };
}

const OUTING_REASON_LABELS: Record<string, string> = {
  client_visit: 'Client visit',
  field_work: 'Field work',
  office_errand: 'Office errand',
  personal: 'Personal work',
  bank: 'Bank',
  medical: 'Medical',
  other: 'Other',
};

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
    @InjectRepository(AttendanceOuting)
    private outingRepository: Repository<AttendanceOuting>,
    private leavesService: LeavesService,
    private employeeService: EmployeeService,
    private notificationsService: NotificationsService,
    private wfhRequestsService: WFHRequestsService,
    private mailService: MailService,
    @InjectRepository(Shift)
    private shiftRepository: Repository<Shift>,
    @InjectRepository(ShiftRosterEntry)
    private rosterRepository: Repository<ShiftRosterEntry>,
  ) { }

  /**
   * Start time from the shift roster for one day, if HR planned that day.
   * Returns undefined when there is no roster entry (use the regular shift),
   * null for a planned day off (no late / early rules apply).
   */
  private async rosterStart(employeeId: string, date: string): Promise<string | null | undefined> {
    try {
      const entry = await this.rosterRepository.findOne({ where: { employeeId, date } });
      if (!entry) return undefined;
      if (!entry.shiftId) return null;
      const shift = await this.shiftRepository.findOne({ where: { id: entry.shiftId } });
      return shift?.startTime ?? undefined;
    } catch {
      return undefined;
    }
  }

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

      const rostered = await this.rosterStart(employeeRecord.id, today);
      const targetOpeningTime = rostered === null
        ? null
        : rostered || employeeRecord.startTime || employeeRecord.checkInTime || (employeeRecord.company ? employeeRecord.company.openingTime : null);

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

      const rosteredStart = await this.rosterStart(resolvedEmployee.id, today);
      targetTime =
        rosteredStart === null
          ? ''
          : rosteredStart ||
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
            metadata: { type: 'attendance', selfAction: true, severity: 'warning' },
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
            metadata: { type: 'attendance', selfAction: true, severity: 'info' },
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
            metadata: { type: 'attendance', selfAction: true, severity: 'success' },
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

    // Checking out while still out ends that outing at the check-out time.
    if (attendance.isOut) {
      await this.closeOpenOuting(attendance, checkOutTime, {
        latitude: checkOutDto.latitude,
        longitude: checkOutDto.longitude,
        closedByCheckout: true,
      });
    }

    // Calculate work hours (lunch and personal outings deducted)
    if (attendance.checkInTime) {
      const { workHours, overtime } = computeWorkHours(
        attendance.checkInTime,
        checkOutTime,
        attendance.personalAwayMinutes,
      );
      attendance.workHours = workHours;
      attendance.overtime = overtime;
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
        metadata: { type: 'attendance', selfAction: true, severity: 'info' },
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
      attendance.workHours = computeWorkHours(
        attendance.checkInTime,
        attendance.checkOutTime,
      ).workHours;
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

    if (filters?.employeeIds) {
      if (!filters.employeeIds.length) return [];
      query.andWhere('attendance.employeeId IN (:...employeeIds)', {
        employeeIds: filters.employeeIds,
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

    const records = await query.getMany();
    await this.attachOutings(records);
    return records;
  }

  async findOne(id: string): Promise<Attendance | null> {
    const record = await this.attendanceRepository.findOne({
      where: { id },
      relations: ['employee', 'employee.user'],
    });
    if (record) await this.attachOutings([record]);
    return record;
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

    if (attendance) await this.attachOutings([attendance]);
    return attendance;
  }

  async getAnalytics(filters?: any): Promise<any> {
    const { startDate, endDate, companyId, departmentId, employeeIds } = filters;

    const query = this.attendanceRepository
      .createQueryBuilder('attendance')
      .leftJoinAndSelect('attendance.employee', 'employee')
      .leftJoinAndSelect('employee.user', 'user')
      .leftJoinAndSelect('employee.department', 'department');

    if (companyId) {
      query.andWhere('employee.companyId = :companyId', { companyId });
    }

    if (employeeIds) {
      query.andWhere(employeeIds.length ? 'attendance.employeeId IN (:...employeeIds)' : '1 = 0', {
        employeeIds,
      });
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
    const allEmployees = await this.employeeService.findAll({ companyId });
    const totalEmployees = employeeIds
      ? allEmployees.filter((e) => employeeIds.includes(e.id))
      : allEmployees;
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
      const { workHours, overtime } = computeWorkHours(
        attendance.checkInTime,
        attendance.checkOutTime,
        attendance.personalAwayMinutes,
      );
      attendance.workHours = workHours;
      attendance.overtime = overtime;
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

    await this.outingRepository.delete({ attendanceId: attendance.id });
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
        await this.outingRepository.delete({ attendanceId: attendance.id });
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
      const { workHours, overtime } = computeWorkHours(
        recordToSave.checkInTime,
        recordToSave.checkOutTime,
        recordToSave.personalAwayMinutes,
      );
      recordToSave.workHours = workHours;
      recordToSave.overtime = overtime;
    } else {
      recordToSave.workHours = 0;
      recordToSave.overtime = 0;
    }

    return this.attendanceRepository.save(recordToSave);
  }

  // ── Mid-day outings ("Going Out" → "I'm Back") ───────────────────────────

  async stepOut(dto: StepOutDto): Promise<Attendance> {
    const attendance = await this.attendanceRepository.findOne({
      where: { id: dto.attendanceId },
    });
    if (!attendance) throw new NotFoundException('Attendance record not found');
    if (!attendance.checkInTime) throw new BadRequestException('You have not checked in yet.');
    if (attendance.checkOutTime) throw new BadRequestException('You have already checked out for today.');
    if (attendance.isOut) throw new BadRequestException('You are already marked as out. Tap "I\'m Back" first.');

    const outTime = this.getISTTimeParts().timeString;
    const isOfficial = isOfficialOutingReason(dto.reason);

    await this.outingRepository.save(
      this.outingRepository.create({
        attendanceId: attendance.id,
        employeeId: attendance.employeeId,
        reason: dto.reason,
        isOfficial,
        description: dto.description?.trim() || null,
        outTime,
        outLatitude: dto.latitude ?? null,
        outLongitude: dto.longitude ?? null,
      }),
    );

    attendance.isOut = true;
    const saved = await this.attendanceRepository.save(attendance);
    await this.attachOutings([saved]);

    this.notifyAdminsOfOuting(attendance.employeeId, 'out', {
      reason: dto.reason,
      description: dto.description,
      time: outTime,
    });

    return saved;
  }

  async stepIn(dto: StepInDto): Promise<Attendance> {
    const attendance = await this.attendanceRepository.findOne({
      where: { id: dto.attendanceId },
    });
    if (!attendance) throw new NotFoundException('Attendance record not found');
    if (!attendance.isOut) throw new BadRequestException('You are not marked as out.');

    const inTime = this.getISTTimeParts().timeString;
    const outing = await this.closeOpenOuting(attendance, inTime, {
      latitude: dto.latitude,
      longitude: dto.longitude,
      closedByCheckout: false,
    });

    const saved = await this.attendanceRepository.save(attendance);
    await this.attachOutings([saved]);

    if (outing) {
      this.notifyAdminsOfOuting(attendance.employeeId, 'in', {
        reason: outing.reason,
        time: inTime,
        durationMinutes: outing.durationMinutes ?? 0,
      });
    }

    return saved;
  }

  async getOutings(attendanceId: string): Promise<AttendanceOuting[]> {
    return this.outingRepository.find({
      where: { attendanceId },
      order: { outTime: 'ASC' },
    });
  }

  /**
   * Ends the open outing at `time` and adds its length to the day's
   * personal/official totals. Mutates `attendance`; the caller saves it.
   */
  private async closeOpenOuting(
    attendance: Attendance,
    time: string,
    opts: { latitude?: number; longitude?: number; closedByCheckout: boolean },
  ): Promise<AttendanceOuting | null> {
    const open = await this.outingRepository.findOne({
      where: { attendanceId: attendance.id, inTime: IsNull() },
      order: { createdAt: 'DESC' },
    });
    attendance.isOut = false;
    if (!open) return null;

    open.inTime = time;
    open.durationMinutes = minutesBetween(open.outTime, time);
    open.inLatitude = opts.latitude ?? null;
    open.inLongitude = opts.longitude ?? null;
    open.closedByCheckout = opts.closedByCheckout;
    await this.outingRepository.save(open);

    if (open.isOfficial) {
      attendance.officialAwayMinutes = (attendance.officialAwayMinutes || 0) + open.durationMinutes;
    } else {
      attendance.personalAwayMinutes = (attendance.personalAwayMinutes || 0) + open.durationMinutes;
    }
    return open;
  }

  /** Puts each record's outings on `record.outings` with one query. */
  private async attachOutings(records: Attendance[]): Promise<void> {
    if (!records.length) return;
    const outings = await this.outingRepository.find({
      where: { attendanceId: In(records.map((r) => r.id)) },
      order: { outTime: 'ASC' },
    });
    const byAttendance = new Map<string, AttendanceOuting[]>();
    for (const o of outings) {
      const list = byAttendance.get(o.attendanceId) || [];
      list.push(o);
      byAttendance.set(o.attendanceId, list);
    }
    for (const r of records) r.outings = byAttendance.get(r.id) || [];
  }

  /** Push notification to the company's admins. Fire-and-forget. */
  private notifyAdminsOfOuting(
    employeeId: string,
    direction: 'out' | 'in',
    info: { reason: string; description?: string; time: string; durationMinutes?: number },
  ): void {
    this.employeeService
      .findOne(employeeId)
      .then((employee) => {
        if (!employee?.company?.id) return;
        const name = `${employee.user?.firstName || ''} ${employee.user?.lastName || ''}`.trim() || 'An employee';
        const label = OUTING_REASON_LABELS[info.reason] || info.reason;
        const time = this.formatTo12Hour(info.time);
        const message =
          direction === 'out'
            ? `${name} stepped out at ${time} (${label}${info.description ? `: ${info.description}` : ''}).`
            : `${name} is back at ${time} after ${info.durationMinutes} min (${label}).`;
        return this.notificationsService.send({
          title: direction === 'out' ? 'Employee Stepped Out' : 'Employee Is Back',
          message,
          type: 'push',
          recipientFilter: 'admin',
          companyId: employee.company.id,
          metadata: { type: 'attendance', severity: 'info' },
        });
      })
      .catch((err) => console.error('[AttendanceService] Outing notification failed:', err));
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

