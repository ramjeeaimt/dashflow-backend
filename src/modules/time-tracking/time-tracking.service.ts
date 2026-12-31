import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { TimeEntry } from './time-entry.entity';
import { Employee } from '../employees/employee.entity';

/**
 * Who is asking. `companyId` null = platform admin (any company).
 * `privileged` people (HR, admins) may act for anyone in their company;
 * everyone else only for their own employee record (`selfEmployeeId`).
 */
export type TimeScope = {
  companyId: string | null;
  privileged: boolean;
  selfEmployeeId: string | null;
};

/** IST calendar-day string, used to bucket entries by "today". */
function istDate(date: Date = new Date()): string {
  return date.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

const ADMIN_ROLE_NAMES = new Set(['ADMIN', 'ADMINISTRATION', 'SUPER ADMIN', 'SUPERADMIN']);

/** Workspace owners are not part of the employee monitoring roster. */
function isWorkspaceAdmin(employee: Employee): boolean {
  const roleField = (employee.role || '').trim().toUpperCase();
  if (ADMIN_ROLE_NAMES.has(roleField)) return true;
  const code = (employee.employeeCode || '').trim().toUpperCase();
  if (code.startsWith('ADM-')) return true;
  return (employee.user?.roles || []).some((role) =>
    ADMIN_ROLE_NAMES.has((role.name || '').trim().toUpperCase()),
  );
}

/**
 * Start of an IST calendar day ("YYYY-MM-DD") as an instant. The columns are
 * `timestamp` (no zone); the driver writes and compares Dates in the server's
 * own zone, so an explicit +05:30 instant gives the same IST day on a UTC host
 * and on an IST host.
 */
function istDayStart(day: string): Date {
  return new Date(`${day}T00:00:00+05:30`);
}

function istDayEnd(day: string): Date {
  return new Date(`${day}T23:59:59.999+05:30`);
}

/** Minutes between two instants, floored at 0. */
function minutesBetween(start: Date, end: Date): number {
  return Math.max(0, Math.round((end.getTime() - start.getTime()) / 60000));
}

@Injectable()
export class TimeTrackingService {
  constructor(
    @InjectRepository(TimeEntry)
    private readonly timeEntryRepository: Repository<TimeEntry>,
    @InjectRepository(Employee)
    private readonly employeeRepository: Repository<Employee>,
  ) {}

  /** The caller's own employee record in their active company. */
  async selfEmployeeId(userId: string, companyId: string | null): Promise<string | null> {
    if (!userId) return null;
    const where: any = companyId ? { userId, companyId } : { userId };
    const me = await this.employeeRepository.findOne({ where });
    return me?.id || null;
  }

  /** Throws unless the caller may act on this employee's time. */
  async assertEmployee(employeeId: string, scope: TimeScope): Promise<void> {
    if (!employeeId) throw new ForbiddenException('An employee is required.');
    if (employeeId === scope.selfEmployeeId) return;
    if (!scope.privileged) throw new ForbiddenException('You can only see and change your own time.');
    if (scope.companyId === null) return;
    const emp = await this.employeeRepository.findOne({ where: { id: employeeId } });
    if (!emp || emp.companyId !== scope.companyId) {
      throw new ForbiddenException('This employee belongs to another company.');
    }
  }

  /** The entry, if the caller may act on it. */
  async ownEntry(id: string, scope: TimeScope): Promise<TimeEntry> {
    const entry = await this.timeEntryRepository.findOne({ where: { id } });
    if (!entry) throw new NotFoundException('Time entry not found');
    await this.assertEmployee(entry.employeeId, scope);
    return entry;
  }

  async startTimer(input: Partial<TimeEntry>) {
    // Only these fields come from the request; never an id, which would
    // overwrite another entry on save.
    const data: Partial<TimeEntry> = {
      employeeId: input?.employeeId,
      taskId: input?.taskId,
      description: input?.description,
      startTime: input?.startTime ? new Date(input.startTime) : new Date(),
      endTime: input?.endTime ? new Date(input.endTime) : (undefined as any),
    };
    if (data.endTime) {
      // A manual entry: both ends set. It must make sense and not overlap.
      await this.assertManualEntry(data.employeeId!, data.startTime!, data.endTime);
    }
    // Guard against two running timers for the same employee — stop any open one
    // first so "elapsed" is never ambiguous.
    if (data.employeeId && !data.endTime) {
      const running = await this.getActive(data.employeeId);
      if (running) {
        await this.stopTimer(running.id, running.description || undefined);
      }
    }

    const entry = this.timeEntryRepository.create(data);

    // A manual entry arrives with both ends set — compute its duration up front.
    if (entry.startTime && entry.endTime && entry.durationMinutes == null) {
      entry.durationMinutes = minutesBetween(new Date(entry.startTime), new Date(entry.endTime));
    }
    return this.timeEntryRepository.save(entry);
  }

  async stopTimer(id: string, description?: string) {
    const entry = await this.timeEntryRepository.findOne({ where: { id } });
    if (!entry) throw new NotFoundException('Time entry not found');
    // Stopping again would move the end time and stretch the hours.
    if (entry.endTime) throw new BadRequestException('This timer is already stopped.');

    entry.endTime = new Date();
    entry.durationMinutes = minutesBetween(new Date(entry.startTime), entry.endTime);
    if (description) entry.description = description;

    return this.timeEntryRepository.save(entry);
  }

  /** The employee's currently-running entry (no endTime), if any. */
  async getActive(employeeId: string): Promise<TimeEntry | null> {
    return this.timeEntryRepository.findOne({
      // IsNull(): a plain `null` is ignored by TypeORM 0.3, which returned
      // the newest entry even when it had already stopped.
      where: { employeeId, endTime: IsNull() },
      relations: ['task'],
      order: { startTime: 'DESC' },
    });
  }

  async update(id: string, data: Partial<TimeEntry>) {
    const entry = await this.timeEntryRepository.findOne({ where: { id } });
    if (!entry) throw new NotFoundException('Time entry not found');

    if (data.startTime !== undefined) entry.startTime = new Date(data.startTime);
    if (data.endTime !== undefined) entry.endTime = data.endTime ? new Date(data.endTime) : (null as any);
    if (data.description !== undefined) entry.description = data.description;
    if (data.taskId !== undefined) entry.taskId = data.taskId;

    if (entry.startTime && entry.endTime) {
      await this.assertManualEntry(entry.employeeId, new Date(entry.startTime), new Date(entry.endTime), entry.id);
      entry.durationMinutes = minutesBetween(new Date(entry.startTime), new Date(entry.endTime));
    }
    return this.timeEntryRepository.save(entry);
  }

  /** End after start, not in the future, and no overlap with the person's other entries. */
  private async assertManualEntry(employeeId: string, start: Date, end: Date, excludeId?: string): Promise<void> {
    if (isNaN(start.getTime()) || isNaN(end.getTime())) {
      throw new BadRequestException('Start and end must be valid times.');
    }
    if (end.getTime() <= start.getTime()) {
      throw new BadRequestException('End time must be after the start time.');
    }
    if (end.getTime() > Date.now() + 5 * 60000) {
      throw new BadRequestException('End time cannot be in the future.');
    }
    // Overlap: another entry that starts before this ends and ends after this
    // starts (a running entry counts as ending now).
    const q = this.timeEntryRepository
      .createQueryBuilder('e')
      .where('e.employeeId = :employeeId', { employeeId })
      .andWhere('e.startTime < :end', { end })
      .andWhere('COALESCE(e.endTime, NOW()) > :start', { start });
    if (excludeId) q.andWhere('e.id <> :excludeId', { excludeId });
    if (await q.getCount()) {
      throw new BadRequestException('This time overlaps another time entry.');
    }
  }

  async remove(id: string) {
    const entry = await this.timeEntryRepository.findOne({ where: { id } });
    if (!entry) throw new NotFoundException('Time entry not found');
    await this.timeEntryRepository.delete(id);
    return { success: true };
  }

  /**
   * Entries for one employee or (when employeeId is omitted) the whole company.
   * Optional [from, to] window filters on start time.
   */
  async findAll(filters: {
    employeeId?: string;
    companyId?: string;
    from?: string;
    to?: string;
    /** Internal: entries that started at/after this instant, or are still running. */
    since?: Date;
  }): Promise<TimeEntry[]> {
    const query = this.timeEntryRepository
      .createQueryBuilder('entry')
      .leftJoinAndSelect('entry.task', 'task')
      .leftJoinAndSelect('entry.employee', 'employee')
      .leftJoinAndSelect('employee.user', 'user')
      .orderBy('entry.startTime', 'DESC');

    if (filters.employeeId) {
      query.andWhere('entry.employeeId = :employeeId', { employeeId: filters.employeeId });
    } else if (filters.companyId) {
      query.andWhere('employee.companyId = :companyId', { companyId: filters.companyId });
    }
    if (filters.from) {
      query.andWhere('entry.startTime >= :from', { from: istDayStart(filters.from) });
    }
    if (filters.to) {
      query.andWhere('entry.startTime <= :to', { to: istDayEnd(filters.to) });
    }
    if (filters.since) {
      query.andWhere('(entry.startTime >= :since OR entry.endTime IS NULL)', { since: filters.since });
    }

    return query.getMany();
  }

  /**
   * Roll-up for the Time Tracking header tiles: hours today / this week, entry
   * and task counts, plus a per-day series for the analytics chart. Scoped to
   * one employee or the whole company.
   */
  async summary(filters: { employeeId?: string; companyId?: string }): Promise<any> {
    const today = istDate();
    const weekAgo = istDate(new Date(Date.now() - 6 * 86400000));
    // Only the last 7 days are loaded; all-time totals are summed in SQL.
    const entries = await this.findAll({ ...filters, since: istDayStart(weekAgo) });
    const totals = await this.allTimeTotals(filters);

    let todayMinutes = 0;
    let weekMinutes = 0;
    const taskIds = new Set<string>();
    const byDay = new Map<string, number>();

    // Seed the last 7 days so the chart has no gaps.
    for (let i = 6; i >= 0; i--) {
      byDay.set(istDate(new Date(Date.now() - i * 86400000)), 0);
    }

    for (const e of entries) {
      const mins = e.durationMinutes ?? (e.endTime ? minutesBetween(new Date(e.startTime), new Date(e.endTime)) : 0);
      const day = istDate(new Date(e.startTime));
      if (day === today) todayMinutes += mins;
      if (day >= weekAgo) weekMinutes += mins;
      if (byDay.has(day)) byDay.set(day, byDay.get(day)! + mins);
      if (e.taskId) taskIds.add(e.taskId);
    }

    const round = (m: number) => Math.round((m / 60) * 100) / 100;

    return {
      todayHours: round(todayMinutes),
      weekHours: round(weekMinutes),
      totalHours: round(totals.minutes),
      totalEntries: totals.entries,
      tasksTracked: Math.max(totals.tasks, taskIds.size),
      activeEntries: entries.filter((e) => !e.endTime).length,
      byDay: [...byDay.entries()].map(([date, mins]) => ({ date, hours: round(mins) })),
    };
  }

  /** All-time minutes, entry count and distinct tasks, summed in the database. */
  private async allTimeTotals(filters: { employeeId?: string; companyId?: string }) {
    const q = this.timeEntryRepository
      .createQueryBuilder('entry')
      .leftJoin('entry.employee', 'employee')
      .select('COALESCE(SUM(entry.durationMinutes), 0)', 'minutes')
      .addSelect('COUNT(entry.id)', 'entries')
      .addSelect('COUNT(DISTINCT entry.taskId)', 'tasks');
    if (filters.employeeId) {
      q.where('entry.employeeId = :employeeId', { employeeId: filters.employeeId });
    } else if (filters.companyId) {
      q.where('employee.companyId = :companyId', { companyId: filters.companyId });
    }
    const raw = await q.getRawOne();
    return {
      minutes: Number(raw?.minutes) || 0,
      entries: Number(raw?.entries) || 0,
      tasks: Number(raw?.tasks) || 0,
    };
  }

  /**
   * Per-employee "today" view for the monitoring dashboard.
   * The roster is active employees only (employment status and login), so
   * inactive people never reach the client. People with no time still appear.
   */
  async teamSummary(companyId: string): Promise<any[]> {
    if (!companyId) return [];

    const employees = (await this.employeeRepository
      .createQueryBuilder('employee')
      .innerJoinAndSelect('employee.user', 'user')
      .leftJoinAndSelect('user.roles', 'roles')
      .leftJoinAndSelect('employee.department', 'department')
      .where('employee.companyId = :companyId', { companyId })
      .andWhere('employee.isDeleted = :isDeleted', { isDeleted: false })
      .andWhere("LOWER(COALESCE(employee.status, 'active')) = 'active'")
      .andWhere('user.isActive = :userActive', { userActive: true })
      .orderBy('user.firstName', 'ASC')
      .addOrderBy('user.lastName', 'ASC')
      .getMany()).filter((emp) => !isWorkspaceAdmin(emp));

    const today = istDate();
    // Today's entries plus anything still running; last activity from SQL.
    const entries = await this.findAll({ companyId, since: istDayStart(today) });
    const lastRows = await this.timeEntryRepository
      .createQueryBuilder('entry')
      .innerJoin('entry.employee', 'employee')
      .select('entry.employeeId', 'employeeId')
      .addSelect('MAX(entry.startTime)', 'last')
      .where('employee.companyId = :companyId', { companyId })
      .groupBy('entry.employeeId')
      .getRawMany();
    const lastByEmployee = new Map<string, Date>(
      lastRows.map((r: any) => [r.employeeId, new Date(r.last)] as [string, Date]),
    );
    const byEmployee = new Map<string, any>();

    for (const e of entries) {
      if (!e.employeeId) continue;
      if (!byEmployee.has(e.employeeId)) {
        byEmployee.set(e.employeeId, {
          todayMinutes: 0,
          active: false,
          activeSince: null as string | null,
          currentTask: null as string | null,
          lastActivity: null as Date | null,
        });
      }
      const row = byEmployee.get(e.employeeId);
      const day = istDate(new Date(e.startTime));
      const mins = e.durationMinutes ?? (e.endTime ? minutesBetween(new Date(e.startTime), new Date(e.endTime)) : minutesBetween(new Date(e.startTime), new Date()));
      if (day === today) row.todayMinutes += mins;
      if (!e.endTime) {
        row.active = true;
        row.activeSince = e.startTime as any;
        row.currentTask = e.task?.title || e.description || 'Working';
      }
      const start = new Date(e.startTime);
      if (!row.lastActivity || start > row.lastActivity) row.lastActivity = start;
    }

    return employees.map((emp) => {
      const track = byEmployee.get(emp.id);
      const name = `${emp.user?.firstName || ''} ${emp.user?.lastName || ''}`.trim() || 'Unknown';
      return {
        employeeId: emp.id,
        name,
        department: emp.department?.name || null,
        avatar: emp.avatar || null,
        employeeType: emp.employeeType || 'office',
        workFromHome: !!emp.workFromHome,
        todayMinutes: track?.todayMinutes || 0,
        todayHours: Math.round(((track?.todayMinutes || 0) / 60) * 100) / 100,
        active: track?.active || false,
        activeSince: track?.activeSince || null,
        currentTask: track?.currentTask || null,
        lastActivity: track?.lastActivity || lastByEmployee.get(emp.id) || null,
      };
    });
  }
}
