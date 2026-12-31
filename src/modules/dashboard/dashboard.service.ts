import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Project } from '../projects/entities/project.entity';
import { Task } from '../projects/entities/task.entity';
import { BadRequestException, Injectable } from '@nestjs/common';
import { EmployeeService } from '../employees/employee.service';
import { AttendanceService } from '../attendance/attendance.service';
import { ProjectsService, isActiveProject } from '../projects/projects.service';
import { LeavesService } from '../leaves/leaves.service';
import { AuditLogService } from '../audit-logs/audit-log.service';
import { FinanceService } from '../finance/finance.service';
import { Between, LessThanOrEqual, MoreThanOrEqual } from 'typeorm';
import { normalizeTaskStatus } from '../projects/tasks.service';
import { Employee } from '../employees/employee.entity';

/** "YYYY-MM-DD" in India time, `daysAgo` days back (the metrics use IST too). */
const istDay = (daysAgo = 0) =>
  new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

/** End of an IST day ("YYYY-MM-DD") as a real instant. */
const istEndOfDay = (day: string) => new Date(`${day}T23:59:59.999+05:30`);

/** Done on the web board ("done") or from the mobile app ("COMPLETED"). */
const isTaskDone = (t: any) => normalizeTaskStatus(t?.status) === 'done';

@Injectable()
export class DashboardService {
  constructor(
    @InjectRepository(Project) private readonly projects: Repository<Project>,
    @InjectRepository(Task) private readonly tasks: Repository<Task>,
    private readonly employeeService: EmployeeService,
    private readonly attendanceService: AttendanceService,
    private readonly projectsService: ProjectsService,
    private readonly leavesService: LeavesService,
    private readonly auditLogService: AuditLogService,
    private readonly financeService: FinanceService,
  ) {}

  async getMetrics(companyId: string, userId?: string) {
    if (!companyId) throw new BadRequestException('Select a workspace.');

    // Use IST today string to match attendance date logic
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    
    const [totalEmployees, activeEmployees, attendanceToday, tasks, projects] = await Promise.all([
        // COUNT instead of hydrating every employee row — only the total is used
        this.employeeService.countByCompany(companyId),
        this.employeeService.countActiveByCompany(companyId),
        // Company-wide attendance for the "Present Today" count
        this.attendanceService.findAll({
            companyId,
            startDate: today,
            endDate: today,
        }),
        this.tasks.find({
          where: { companyId },
          select: ['id', 'status', 'assigneeId', 'createdById'],
        }),
        this.projects.find({ where: { companyId }, select: ['id', 'status', 'phase'] }),
    ]);

    const activeProjects = projects.filter(isActiveProject).length;

    let displayTasks = tasks;
    if (userId) {
        // assigneeId holds an employee id, createdById a user id.
        const me = await this.employeeService.findByUserId(userId).catch(() => null);
        const myEmployeeId = me?.id || null;
        displayTasks = tasks.filter(
          (t: any) => (myEmployeeId && t.assigneeId === myEmployeeId) || t.createdById === userId,
        );
    }

    const completedTasks = displayTasks.filter(isTaskDone).length;
    const totalTasks = displayTasks.length;
    const productivityScore = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;

    const attendanceBreakdown = {
      early: attendanceToday.filter(a => a.status === 'early_checkin').length,
      late: attendanceToday.filter(a => a.status === 'late').length,
      onTime: attendanceToday.filter(a => ['present', 'half-day', 'early_departure'].includes(a.status)).length,
    };

    // Calculate individual status if userId is provided
    let userAttendance: { status?: string } | null = null;
    if (userId) {
        userAttendance = attendanceToday.find(a => a.employee?.userId === userId || a.employeeId === userId) ?? null;
    }

    return {
      totalEmployees,
      activeEmployees,
      formerEmployees: Math.max(0, totalEmployees - activeEmployees),
      workspaceEmpty: totalEmployees === 0 && projects.length === 0 && tasks.length === 0 && attendanceToday.length === 0,
      presentToday: attendanceToday.length,
      attendanceBreakdown,
      userStatus: userAttendance ? (userAttendance as any).status : 'absent',
      tasksCompleted: completedTasks,
      avgProductivity: productivityScore,
      activeProjects,
    };
  }

  /**
   * The company's tasks with only the columns the dashboard needs (no
   * relations). `take` limits it to the newest ones.
   */
  private companyTasks(
    companyId: string,
    take?: number,
    userScope?: { employeeId: string | null; userId: string },
    dueFrom?: Date,
  ) {
    const qb = this.tasks
      .createQueryBuilder('task')
      .leftJoin('task.project', 'project')
      .select([
        'task.id',
        'task.title',
        'task.description',
        'task.status',
        'task.deadline',
        'task.assigneeId',
        'task.assigneeIds',
        'task.createdById',
        'task.createdAt',
        'task.updatedAt',
        'task.completedAt',
      ])
      .where('(task.companyId = :companyId OR project.companyId = :companyId)', { companyId });
    if (dueFrom) {
      qb.andWhere('task.deadline >= :dueFrom', { dueFrom }).orderBy('task.deadline', 'ASC');
    } else {
      qb.orderBy('task.createdAt', 'DESC');
    }
    if (userScope) {
      const mine: string[] = ['task.createdById = :me'];
      if (userScope.employeeId) {
        mine.push('task.assigneeId = :emp', `task.assigneeIds LIKE :empLike`);
      }
      qb.andWhere(`(${mine.join(' OR ')})`, {
        me: userScope.userId,
        emp: userScope.employeeId,
        empLike: `%${userScope.employeeId}%`,
      });
    }
    if (take) qb.take(take);
    return qb.getMany();
  }

  async getChartData(companyId: string) {
    if (!companyId) throw new BadRequestException('Select a workspace.');
    // The last 7 days in India time, oldest first.
    const days = Array.from({ length: 7 }, (_, i) => istDay(6 - i));
    const weekday = (day: string) =>
      new Date(`${day}T12:00:00+05:30`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'Asia/Kolkata' });

    // One grouped COUNT query for the whole week instead of 7 full-join loads
    const [tasks, presentByDate] = await Promise.all([
      this.companyTasks(companyId),
      this.attendanceService.countByDate(companyId, days[0], days[days.length - 1]),
    ]);

    const attendanceData = days.map((day) => ({
      date: weekday(day),
      present: presentByDate[day] || 0,
    }));

    // Share of tasks that existed by the end of each day which were done by then.
    const doneAt = (t: any) => (isTaskDone(t) ? new Date(t.completedAt || t.updatedAt) : null);
    const productivityData = days.map((day) => {
      const endOfDay = istEndOfDay(day);
      const existing = tasks.filter((t: any) => new Date(t.createdAt) <= endOfDay);
      const done = existing.filter((t: any) => {
        const at = doneAt(t);
        return at && at <= endOfDay;
      }).length;

      return {
        date: weekday(day),
        value: existing.length ? Math.round((done / existing.length) * 100) : 0,
      };
    });

    return {
      attendance: attendanceData,
      productivity: productivityData,
    };
  }

  /** `limit` is set for people who may only see some leave records. */
  async getFeedData(
    companyId: string,
    userId?: string,
    limit?: { employeeIds: string[]; userId: string } | null,
  ) {
    if (!companyId) throw new BadRequestException('Select a workspace.');
    const leaveScope = limit ? { companyId, employeeIds: limit.employeeIds } : { companyId };
    // Someone limited to their own records (or asking for their own view)
    // sees only their own tasks and audit lines, and no new-hire list.
    const ownerId = limit?.userId || userId || null;
    const me = ownerId ? await this.employeeService.findByUserId(ownerId).catch(() => null) : null;
    const taskScope = ownerId ? { employeeId: me?.id || null, userId: ownerId } : undefined;
    // 1. The newest rows per source only: the feed shows 10.
    const [employees, companyLeaves, tasks, upcomingTasks, auditLogs] = await Promise.all([
      ownerId
        ? Promise.resolve([] as Employee[])
        : this.tasks.manager.find(Employee, {
            where: { companyId },
            relations: ['user'],
            order: { createdAt: 'DESC' },
            take: 10,
          }),
      this.leavesService.findAll(leaveScope).then((rows) => rows.slice(0, 10)),
      this.companyTasks(companyId, 10, taskScope),
      this.upcomingDeadlines(companyId, taskScope),
      this.auditLogService.findRecentForCompany(companyId, 50),
    ]);

    // Map Employees
    const employeeActivities = employees.map(emp => {
      let roleDisplay = emp.role || 'Employee';
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(roleDisplay);
      if (isUuid) {
        roleDisplay = 'Employee';
      }
      return {
        id: `emp-${emp.id}`,
        type: 'info',
        message: `${emp.user?.firstName || 'New user'} ${emp.user?.lastName || ''} was added to the system as ${roleDisplay}`,
        createdAt: new Date(emp.createdAt || emp.hireDate || new Date()),
      };
    });

    // Map Leaves
    const leaveActivities = companyLeaves.map(leave => ({
      id: `leave-${leave.id}`,
      type: 'leave',
      message: `${leave.employee?.user?.firstName || 'Employee'} ${leave.employee?.user?.lastName || ''} requested a ${leave.type || 'Leave'} leave (${leave.status})`,
      createdAt: new Date(leave.createdAt || new Date()),
    }));

    // Map Tasks
    const taskActivities = tasks.map(task => ({
      id: `task-${task.id}`,
      type: 'task',
      message: `Task "${task.title}" was ${isTaskDone(task) ? 'completed' : 'created'}`,
      createdAt: new Date(task.createdAt || new Date()),
    }));

    // Map Audit Logs (already company-scoped in SQL)
    const auditActivities = auditLogs
      .filter(log => !ownerId || log.user?.id === ownerId)
      .map(log => ({
        id: `audit-${log.id}`,
        type: log.action.toLowerCase().includes('task') ? 'task' : 
              log.action.toLowerCase().includes('leave') ? 'leave' : 'info',
        message: `${log.user?.firstName || 'User'} ${log.user?.lastName || ''}: ${log.action}`,
        createdAt: new Date(log.createdAt),
      }));

    // Merge and sort
    const combined = [
      ...employeeActivities,
      ...leaveActivities,
      ...taskActivities,
      ...auditActivities,
    ];

    combined.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

    const recentActivity = combined.slice(0, 10).map(act => ({
      id: act.id,
      type: act.type,
      message: act.message,
      time: this.getRelativeTime(act.createdAt),
    }));

    // 💡 Personalization: pending approvals are only rendered for admins, so the
    // query is skipped entirely for the employee view (its result was unused).
    const pendingLeaves = userId
        ? []
        : await this.leavesService.findAll({ status: 'PENDING', ...leaveScope });

    const upcomingEvents = upcomingTasks
      .map(t => ({
        id: t.id,
        title: t.title,
        date: new Date(t.deadline).toLocaleDateString(),
        time: 'Due Date',
        type: 'deadline',
        description: t.description || 'Task deadline approaching',
      }));

    // Add approved leaves to upcoming events if it's for an employee
    if (userId) {
        // employeeId filter resolves to employee.userId in the leaves query —
        // same predicate the old JS filter applied, now done in SQL
        const myLeaves = await this.leavesService.findAll({ status: 'APPROVED', employeeId: userId });

        myLeaves.forEach(l => {
            upcomingEvents.push({
                id: l.id,
                title: `Leave: ${l.type}`,
                date: `${l.startDate} to ${l.endDate}`,
                time: 'Approved',
                type: 'leave',
                description: `Your ${l.type} leave has been approved.`
            });
        });
    }

    return {
      recentActivity,
      pendingApprovals: userId ? [] : pendingLeaves.slice(0, 5).map(l => ({
        id: l.id,
        title: `Leave: ${l.type}`,
        subtitle: `From: ${l.employee?.user?.firstName || 'Employee'} ${l.employee?.user?.lastName || ''}`,
        status: 'pending'
      })),
      upcomingEvents,
    };
  }

  /** Open tasks with a deadline from today on, soonest first (only the person's own when scoped). */
  private async upcomingDeadlines(companyId: string, userScope?: { employeeId: string | null; userId: string }) {
    const today = new Date(`${istDay(0)}T00:00:00+05:30`);
    const rows = await this.companyTasks(companyId, 50, userScope, today);
    return rows.filter((t: any) => !isTaskDone(t)).slice(0, 5);
  }

  async getFinancials(companyId: string) {
    const summary = await this.financeService.getFinancialSummary(companyId);
    return {
      totalPayroll: Math.round(summary.totalPayroll),
      totalExpenses: Math.round(summary.totalExpenses),
      turnover: Math.round(summary.turnover),
      netProfit: Math.round(summary.turnover - summary.grandTotalOutgoing),
      currency: summary.currency,
      outgoingTotal: Math.round(summary.grandTotalOutgoing),
    };
  }

  private getRelativeTime(date: Date): string {
    const now = new Date();
    const diffInSeconds = Math.floor((now.getTime() - date.getTime()) / 1000);
    
    if (diffInSeconds < 60) return 'Just now';
    if (diffInSeconds < 3600) return `${Math.floor(diffInSeconds / 60)}m ago`;
    if (diffInSeconds < 86400) return `${Math.floor(diffInSeconds / 3600)}h ago`;
    return date.toLocaleDateString();
  }
}
