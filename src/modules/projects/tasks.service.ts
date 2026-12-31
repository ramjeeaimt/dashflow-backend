import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In } from 'typeorm';
import { INACTIVE_PROJECT_STATUSES, isActiveProject } from './projects.service';
import { companyIdOf, isAdminRole } from '../../common/platform';
import { Task } from './entities/task.entity';
import { TaskComment } from './entities/task-comment.entity';
import { TaskActivity } from './entities/task-activity.entity';
import { TaskTimeLog } from './entities/task-time-log.entity';
import { TimeEntry } from '../time-tracking/time-entry.entity';
import { Project } from './entities/project.entity';
import { Employee } from '../employees/employee.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { TaskAlarmService } from '../scheduled-reminders/task-alarm.service';
import { AbilityFactory, Action } from '../access-control/ability.factory';

const PRIVILEGED_ROLES = new Set([
  'admin',
  'super admin',
  'owner',
  'manager',
  'cto',
  'hr',
]);

/**
 * The mobile app and older clients write their own status words (PENDING,
 * COMPLETED, in_progress…). Fold them onto the board's four columns so a task
 * never drops out of the board because of how it was saved.
 */
const STATUS_ALIASES: Record<string, string> = {
  todo: 'todo',
  'to-do': 'todo',
  to_do: 'todo',
  pending: 'todo',
  open: 'todo',
  new: 'todo',
  'in-progress': 'in-progress',
  in_progress: 'in-progress',
  inprogress: 'in-progress',
  'in progress': 'in-progress',
  started: 'in-progress',
  ongoing: 'in-progress',
  review: 'review',
  'in-review': 'review',
  in_review: 'review',
  testing: 'review',
  done: 'done',
  completed: 'done',
  complete: 'done',
  closed: 'done',
  resolved: 'done',
};

export function normalizeTaskStatus(value: any): string | null {
  if (value == null || value === '') return null;
  const raw = String(value).trim().toLowerCase();
  if (STATUS_ALIASES[raw]) return STATUS_ALIASES[raw];
  const slug = raw
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (value: any) => typeof value === 'string' && UUID.test(value);

const LEFT_STATUSES = new Set(['inactive', 'terminated', 'resigned', 'left']);
/** True once a person no longer works in the company their record belongs to. */
export const hasLeft = (employee: { status?: string; isDeleted?: boolean }) =>
  !!employee.isDeleted || LEFT_STATUSES.has(String(employee.status || '').trim().toLowerCase());

const PRIORITIES = ['low', 'medium', 'high', 'urgent'];

/** Fields only the task's creator (or a privileged user) may change. */
const OWNER_ONLY_FIELDS = [
  'title',
  'description',
  'priority',
  'deadline',
  'dueDate',
  'startDate',
  'estimatedHours',
  'tags',
  'assigneeId',
  'assigneeIds',
  'projectId',
];

/** Fields a value-change on which is worth an activity-log entry, with labels. */
const TRACKED_FIELDS: Record<string, string> = {
  title: 'title',
  description: 'description',
  status: 'status',
  priority: 'priority',
  progress: 'progress',
  deadline: 'due date',
  startDate: 'start date',
  assigneeId: 'assignee',
  assigneeIds: 'assignees',
  projectId: 'project',
  estimatedHours: 'estimate',
  tags: 'tags',
};

/**
 * The identity acting on a task, resolved once per request from `req.user`.
 * `employeeId` links the user to their employee row (used for "assigned to me"
 * visibility); `privileged` gates seeing/assigning across the whole company.
 */
export interface TaskActor {
  userId: string;
  name: string;
  companyId: string;
  employeeId: string | null;
  privileged: boolean;
  canCreate: boolean;
  /** Request-scoped cache of the projects this person is on. */
  projectIds?: Promise<string[]>;
}

@Injectable()
export class TasksService implements OnModuleInit {
  constructor(
    @InjectRepository(Task)
    private readonly taskRepository: Repository<Task>,
    @InjectRepository(TaskComment)
    private readonly commentRepository: Repository<TaskComment>,
    @InjectRepository(TaskActivity)
    private readonly activityRepository: Repository<TaskActivity>,
    @InjectRepository(TaskTimeLog)
    private readonly timeLogRepository: Repository<TaskTimeLog>,
    @InjectRepository(TimeEntry)
    private readonly timeEntryRepository: Repository<TimeEntry>,
    @InjectRepository(Project)
    private readonly projectRepository: Repository<Project>,
    @InjectRepository(Employee)
    private readonly employeeRepository: Repository<Employee>,
    private readonly notificationsService: NotificationsService,
    private readonly taskAlarms: TaskAlarmService,
    private readonly abilityFactory: AbilityFactory,
  ) {}

  async onModuleInit() {
    try {
      await this.taskRepository.query(
        'ALTER TABLE "task" ADD COLUMN IF NOT EXISTS "assigneeIds" text;',
      );
      await this.taskRepository.query(
        'ALTER TABLE "task" ADD COLUMN IF NOT EXISTS "assigneeStatuses" jsonb;',
      );
    } catch (err) {
      console.error('[TasksService] Failed to ensure task columns:', err?.message);
    }
  }

  // ---- actor resolution ---------------------------------------------------

  canManageProjects(user: Parameters<AbilityFactory['createForUser']>[0]): boolean {
    return this.abilityFactory.createForUser(user).can(Action.Update, 'project');
  }

  async resolveActor(user: any): Promise<TaskActor> {
    const roleNames: string[] = (user?.roles || []).map((r: any) =>
      String(r?.name || r).toLowerCase(),
    );
    // Managers by role name, or anyone whose role grants `update task`, run the
    // whole board: they see every task in the company and can edit any of them.
    let canUpdateAny = false;
    let canCreate = false;
    try {
      const ability = this.abilityFactory.createForUser(user);
      canUpdateAny = ability.can(Action.Update, 'task');
      canCreate = ability.can(Action.Create, 'task');
    } catch {
      /* fall back to role names */
    }
    const privileged =
      roleNames.some((r) => PRIVILEGED_ROLES.has(r)) ||
      // A role with the "Admin role" tick in the active company.
      (user?.roles || []).some((r: any) => typeof r === 'object' && isAdminRole(r, companyIdOf(user))) ||
      canUpdateAny;

    let employeeId: string | null = null;
    const companyId = companyIdOf(user);
    if (!companyId) throw new ForbiddenException('No active company.');
    if (companyId) {
      // Their record in the workspace they are working in. Someone removed or
      // gone from it no longer counts as an assignee or project member there.
      const employee = await this.employeeRepository.findOne({
        where: { userId: user.id, companyId, isDeleted: false },
      });
      employeeId = employee && !hasLeft(employee) ? employee.id : null;
    }

    return {
      userId: user.id,
      name: `${user.firstName || ''} ${user.lastName || ''}`.trim() || user.email,
      companyId,
      employeeId,
      privileged,
      canCreate: privileged || canCreate,
    };
  }

  // ---- reads --------------------------------------------------------------

  async boardOptions(actor: TaskActor, includeInactive: boolean) {
    const companyId = actor.companyId;
    if (!companyId) return { projects: [], employees: [] };
    const ids = actor.privileged ? null : await this.actorProjectIds(actor);
    const projects = await this.projectRepository.find({
      where: ids ? { companyId, id: In(ids) } : { companyId },
      select: ['id', 'projectName', 'status', 'phase'],
    });
    const people = actor.canCreate ? await this.employeeRepository.createQueryBuilder('e')
      .leftJoin('e.user', 'u')
      .select(['e.id', 'e.status', 'u.id', 'u.firstName', 'u.lastName'])
      .where('e.companyId = :companyId AND e.isDeleted = false', { companyId })
      .andWhere('COALESCE(u.isActive, true) = true')
      .getMany() : [];
    return {
      projects: actor.privileged && includeInactive ? projects : projects.filter(isActiveProject),
      employees: people.filter(e => !hasLeft(e)).map(e => ({
        id: e.id, name: [e.user?.firstName, e.user?.lastName].filter(Boolean).join(' ') || 'Unnamed',
      })),
    };
  }

  async findTasks(
    actor: TaskActor,
    filters: {
      projectId?: string;
      assigneeId?: string;
      search?: string;
      status?: string;
      priority?: string;
      due?: string;
      mine?: boolean;
      group?: string;
      includeInactive?: boolean;
    } = {},
  ): Promise<any[]> {
    if (!actor.companyId) return [];
    if (filters.projectId && !isUuid(filters.projectId)) return [];
    if (filters.assigneeId && filters.assigneeId !== '__unassigned__' && !isUuid(filters.assigneeId)) return [];

    const query = this.taskRepository
      .createQueryBuilder('task')
      .leftJoinAndSelect('task.assignee', 'assignee')
      .leftJoinAndSelect('assignee.user', 'assigneeUser')
      .leftJoinAndSelect('task.project', 'project')
      .where('task.companyId = :companyId', { companyId: actor.companyId })
      .orderBy('task.order', 'ASC')
      .addOrderBy('task.createdAt', 'DESC');

    if (filters.projectId) {
      query.andWhere('task.projectId = :projectId', { projectId: filters.projectId });
    }
    if (filters.assigneeId === '__unassigned__') {
      query.andWhere("(task.assigneeId IS NULL AND (task.assigneeIds IS NULL OR task.assigneeIds = ''))");
    } else if (filters.assigneeId) {
      query.andWhere(
        '(task.assigneeId = :assigneeId OR task.assigneeIds LIKE :assigneeLike)',
        { assigneeId: filters.assigneeId, assigneeLike: `%${filters.assigneeId}%` },
      );
    }
    if (filters.status) {
      const normalized = normalizeTaskStatus(filters.status);
      if (normalized) query.andWhere('LOWER(task.status) = :status', { status: normalized });
    }
    if (filters.priority) {
      query.andWhere('LOWER(task.priority) = :priority', {
        priority: String(filters.priority).trim().toLowerCase(),
      });
    }
    if (filters.search && filters.search.trim()) {
      const term = `%${filters.search.trim().toLowerCase()}%`;
      query.andWhere(
        "(LOWER(task.title) LIKE :term OR LOWER(COALESCE(task.description, '')) LIKE :term OR LOWER(COALESCE(assigneeUser.firstName, '') || ' ' || COALESCE(assigneeUser.lastName, '')) LIKE :term)",
        { term },
      );
    }
    if (filters.group && filters.group.trim()) {
      query.andWhere("LOWER(COALESCE(task.tags, '')) LIKE :groupTerm", {
        groupTerm: `%${filters.group.trim().toLowerCase()}%`,
      });
    }
    if (filters.mine && actor.employeeId) {
      query.andWhere(
        '(task.assigneeId = :mineEmpId OR task.assigneeIds LIKE :mineEmpLike)',
        { mineEmpId: actor.employeeId, mineEmpLike: `%${actor.employeeId}%` },
      );
    } else if (filters.mine && !actor.employeeId) {
      return [];
    }
    if (filters.due) {
      const now = new Date();
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const endOfToday = new Date(startOfToday.getTime() + 86_400_000);
      const endOfWeek = new Date(startOfToday.getTime() + 7 * 86_400_000);
      if (filters.due === 'overdue') {
        query.andWhere("task.deadline IS NOT NULL AND task.deadline < :startOfToday AND LOWER(task.status) != 'done'", {
          startOfToday,
        });
      } else if (filters.due === 'today') {
        query.andWhere('task.deadline >= :startOfToday AND task.deadline < :endOfToday', {
          startOfToday,
          endOfToday,
        });
      } else if (filters.due === 'week') {
        query.andWhere('task.deadline >= :startOfToday AND task.deadline < :endOfWeek', {
          startOfToday,
          endOfWeek,
        });
      } else if (filters.due === 'none') {
        query.andWhere('task.deadline IS NULL');
      }
    }
    if (!actor.privileged || !filters.includeInactive) {
      query.andWhere(
        "(task.projectId IS NULL OR (project.companyId = :companyId AND LOWER(TRIM(COALESCE(project.status, ''))) NOT IN (:...inactive) AND LOWER(TRIM(COALESCE(project.phase, ''))) NOT IN (:...inactive)))",
        { inactive: [...INACTIVE_PROJECT_STATUSES] },
      );
    }

    // Non-privileged users only see tasks they own, are assigned, or that sit in
    // a project they're a member of.
    if (!actor.privileged) {
      const projectIds = await this.actorProjectIds(actor);
      query.andWhere(
        '(task.assigneeId = :empId OR task.assigneeIds LIKE :empLike OR task.createdById = :userId' +
          (projectIds.length ? ' OR task.projectId IN (:...projectIds)' : '') +
          ')',
        {
          empId: actor.employeeId || '00000000-0000-0000-0000-000000000000',
          empLike: `%${actor.employeeId || '00000000-0000-0000-0000-000000000000'}%`,
          userId: actor.userId,
          ...(projectIds.length ? { projectIds } : {}),
        },
      );
    }

    const tasks = await query.getMany();
    return this.decorateMany(tasks, actor);
  }

  async getTaskDetail(id: string, actor: TaskActor): Promise<any> {
    const task = await this.loadVisible(id, actor, ['assignee', 'assignee.user', 'project']);

    // Automatically mark the task as seen when an assignee opens it.
    if (actor.employeeId && this.taskAssigneeIds(task).includes(actor.employeeId)) {
      const statuses = { ...(task.assigneeStatuses || {}) };
      const existing = statuses[actor.employeeId] || {
        seenAt: null,
        acceptance: 'pending' as const,
        respondedAt: null,
      };
      if (!existing.seenAt) {
        statuses[actor.employeeId] = {
          ...existing,
          seenAt: new Date().toISOString(),
        };
        task.assigneeStatuses = statuses;
        await this.setAssigneeStatus(task.id, actor.employeeId, statuses[actor.employeeId], true);
      }
    }

    const [subtasks, comments, activity, timeLogs, timerEntries, parent] = await Promise.all([
      this.taskRepository.find({
        where: { parentTaskId: id, companyId: actor.companyId },
        relations: ['assignee', 'assignee.user'],
        order: { order: 'ASC', createdAt: 'ASC' },
      }),
      this.commentRepository.find({ where: { taskId: id }, order: { createdAt: 'ASC' } }),
      this.activityRepository.find({ where: { taskId: id }, order: { createdAt: 'DESC' } }),
      this.timeLogRepository.find({ where: { taskId: id }, order: { createdAt: 'DESC' } }),
      // Time tracked with the timer on the Time Tracking page counts too.
      this.timeEntryRepository.find({
        where: { taskId: id },
        relations: ['employee', 'employee.user'],
        order: { startTime: 'DESC' },
      }),
      task.parentTaskId
        ? this.taskRepository.findOne({ where: { id: task.parentTaskId, companyId: actor.companyId } })
        : Promise.resolve(null),
    ]);

    const logs = this.mergeTimeLogs(task, timeLogs, timerEntries);

    let parentTitle = parent?.title || null;
    if (parent && !actor.privileged) {
      try { await this.assertCanView(parent, actor); }
      catch (error) {
        if (!(error instanceof ForbiddenException)) throw error;
        parentTitle = null;
      }
    }
    const decoratedSubtasks = await this.decorateMany(subtasks, actor);
    const decoratedTask = await this.decorateOne(task, actor, {
      subtaskCount: subtasks.length,
      subtaskDone: subtasks.filter((s) => s.status === 'done').length,
      commentCount: comments.length,
      timeLogged: Math.round(logs.reduce((sum, l: any) => sum + Number(l.hours || 0), 0) * 100) / 100,
      parentTitle,
    });

    return {
      ...decoratedTask,
      subtasks: decoratedSubtasks,
      comments,
      activity,
      timeLogs: logs,
    };
  }

  async getComments(id: string, actor: TaskActor): Promise<TaskComment[]> {
    await this.loadVisible(id, actor);
    return this.commentRepository.find({ where: { taskId: id }, order: { createdAt: 'ASC' } });
  }

  async getActivity(id: string, actor: TaskActor): Promise<TaskActivity[]> {
    await this.loadVisible(id, actor);
    return this.activityRepository.find({ where: { taskId: id }, order: { createdAt: 'DESC' } });
  }

  async getTimeLogs(id: string, actor: TaskActor): Promise<any[]> {
    const task = await this.loadVisible(id, actor);
    const [timeLogs, timerEntries] = await Promise.all([
      this.timeLogRepository.find({ where: { taskId: id }, order: { createdAt: 'DESC' } }),
      this.timeEntryRepository.find({
        where: { taskId: id },
        relations: ['employee', 'employee.user'],
        order: { startTime: 'DESC' },
      }),
    ]);
    return this.mergeTimeLogs(task, timeLogs, timerEntries);
  }

  /** Manual time logs plus finished timer entries, newest first. */
  private mergeTimeLogs(task: Task, timeLogs: TaskTimeLog[], timerEntries: TimeEntry[]): any[] {
    return [
      ...timeLogs.map((t) => ({ ...t, hours: Number(t.hours), source: 'manual' })),
      ...timerEntries
        .filter((e) => e.durationMinutes != null && e.durationMinutes > 0)
        .map((e) => ({
          id: `timer-${e.id}`,
          taskId: task.id,
          userName: e.employee?.user
            ? `${e.employee.user.firstName || ''} ${e.employee.user.lastName || ''}`.trim()
            : 'Timer',
          hours: Math.round((e.durationMinutes / 60) * 100) / 100,
          note: e.description && e.description !== task.title ? e.description : 'Timer',
          workDate: e.startTime ? new Date(e.startTime).toLocaleDateString('en-CA') : null,
          createdAt: e.startTime,
          source: 'timer',
        })),
    ].sort((a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }

  // ---- writes -------------------------------------------------------------

  async createTask(data: any, actor: TaskActor): Promise<any> {
    if (!actor.companyId) throw new BadRequestException('Your account is not linked to a company.');
    if (!actor.canCreate) throw new ForbiddenException('Your role cannot create tasks.');
    const title = String(data?.title || '').trim();
    if (!title) throw new BadRequestException('Task title is required.');
    const status = normalizeTaskStatus(data.status) || 'todo';
    const assigneeIds = this.parseAssigneeIds(data.assigneeIds, data.assigneeId);
    const primaryAssigneeId = assigneeIds[0] || null;
    const refs = await this.checkRefs(
      {
        projectId: data.projectId || null,
        assigneeIds,
        parentTaskId: data.parentTaskId || null,
      },
      actor,
    );
    // A subtask may only hang off a task the actor can see.
    if (refs.parent) {
      await this.assertCanView(refs.parent, actor);
      if (data.projectId && data.projectId !== refs.parent.projectId) {
        throw new BadRequestException('Subtasks must belong to the same project as their parent.');
      }
    }

    // New tasks land at the top of their column.
    const minOrder = await this.taskRepository
      .createQueryBuilder('task')
      .select('MIN(task.order)', 'min')
      .where('task.companyId = :companyId AND task.status = :status', {
        companyId: actor.companyId,
        status,
      })
      .getRawOne();

    const task = this.taskRepository.create(<Task><any>{
      title,
      description: data.description || null,
      status,
      priority: this.priority(data.priority) || 'medium',
      progress: this.clampProgress(data.progress, status),
      deadline: this.parseDate(data.deadline ?? data.dueDate),
      startDate: this.parseDate(data.startDate),
      estimatedHours: data.estimatedHours != null ? Number(data.estimatedHours) : null,
      tags: this.parseTags(data.tags),
      // A subtask without its own project inherits the parent's.
      projectId: data.projectId || refs.parent?.projectId || null,
      assigneeId: primaryAssigneeId,
      assigneeIds: assigneeIds.length ? assigneeIds : null,
      parentTaskId: data.parentTaskId || null,
      companyId: actor.companyId,
      order: (minOrder?.min ?? 0) - 1,
      createdById: actor.userId,
      createdByName: actor.name,
      completedAt: status === 'done' ? new Date() : null,
    });

    const saved = await this.taskRepository.save(task);

    await this.log(saved.id, 'created', actor, `created this task`);
    if (saved.parentTaskId) {
      await this.log(saved.parentTaskId, 'subtask_added', actor, `added subtask "${saved.title}"`);
    }
    if (assigneeIds.length) {
      const names = await this.employeeNames(assigneeIds);
      await this.log(saved.id, 'assigned', actor, `assigned to ${names.join(', ')}`);
      this.notifyAssignees(saved, assigneeIds, actor).catch(() => undefined);
    }
    this.noticeAdmins(saved, actor, 'created task', 'created');
    await this.syncAlarmFor(assigneeIds);

    return this.getTaskDetail(saved.id, actor);
  }

  async updateTask(id: string, data: any, actor: TaskActor): Promise<any> {
    const task = await this.loadVisible(id, actor);
    const previousAssigneeIds = this.taskAssigneeIds(task);
    const previousStatus = task.status;
    const previousDeadline = task.deadline ? new Date(task.deadline).getTime() : null;
    data = data || {};

    // People who can see a task (assignee, project members) may move it along;
    // reshaping it — title, dates, who owns it — is for its creator or a manager.
    if (!this.canEdit(task, actor)) {
      const blocked = OWNER_ONLY_FIELDS.filter(
        (f) => data[f] !== undefined && !this.sameValue(f, (task as any)[f === 'dueDate' ? 'deadline' : f], data[f]),
      );
      if (blocked.length) {
        throw new ForbiddenException(
          'Only the person who created this task or a manager can change its details. You can update its status and progress.',
        );
      }
    }

    // Normalise incoming values against the entity's own types.
    const incoming: Record<string, any> = {};
    if (data.title !== undefined) {
      const title = String(data.title || '').trim();
      if (!title) throw new BadRequestException('Task title is required.');
      incoming.title = title;
    }
    if (data.description !== undefined) incoming.description = data.description || null;
    if (data.status !== undefined) {
      const status = normalizeTaskStatus(data.status);
      if (!status) throw new BadRequestException(`Unknown status "${data.status}".`);
      incoming.status = status;
    }
    if (data.priority !== undefined) {
      const priority = this.priority(data.priority);
      if (!priority) throw new BadRequestException(`Unknown priority "${data.priority}".`);
      incoming.priority = priority;
    }
    if (data.progress !== undefined)
      incoming.progress = this.clampProgress(data.progress, incoming.status ?? task.status);
    if (data.deadline !== undefined || data.dueDate !== undefined)
      incoming.deadline = this.parseDate(data.deadline ?? data.dueDate);
    if (data.startDate !== undefined) incoming.startDate = this.parseDate(data.startDate);
    if (data.estimatedHours !== undefined)
      incoming.estimatedHours = data.estimatedHours != null ? Number(data.estimatedHours) : null;
    if (data.tags !== undefined) incoming.tags = this.parseTags(data.tags);
    if (data.assigneeIds !== undefined) {
      const nextIds = this.parseAssigneeIds(data.assigneeIds);
      incoming.assigneeIds = nextIds.length ? nextIds : null;
      incoming.assigneeId = nextIds[0] || null;
    } else if (data.assigneeId !== undefined) {
      const nextIds = this.parseAssigneeIds(undefined, data.assigneeId);
      incoming.assigneeId = nextIds[0] || null;
      incoming.assigneeIds = nextIds.length ? nextIds : null;
    }
    if (data.projectId !== undefined) incoming.projectId = data.projectId || null;
    if (data.order !== undefined && Number.isFinite(Number(data.order))) incoming.order = Math.round(Number(data.order));
    // Only what actually changes: saving an old task must not fail because an
    // existing assignee has since left.
    const nextAssigneeIds: string[] =
      incoming.assigneeIds !== undefined ? incoming.assigneeIds || [] : previousAssigneeIds;
    const addedAssigneeIds = nextAssigneeIds.filter((eid) => !previousAssigneeIds.includes(eid));
    await this.checkRefs(
      {
        projectId: incoming.projectId !== task.projectId ? incoming.projectId : null,
        assigneeIds: addedAssigneeIds,
      },
      actor,
    );

    // Moving into / out of "done" keeps completedAt and progress coherent.
    const currentStatus = normalizeTaskStatus(task.status) || 'todo';
    if (incoming.status && incoming.status !== currentStatus) {
      if (incoming.status === 'done') {
        incoming.completedAt = new Date();
        if (incoming.progress === undefined) incoming.progress = 100;
      } else if (currentStatus === 'done') {
        incoming.completedAt = null;
      }
    }

    const changes = this.diff(task, incoming);
    Object.assign(task, incoming);
    const saved = await this.taskRepository.save(task);

    // One activity row per meaningful change, with resolved labels.
    for (const change of changes) {
      if (change.field === 'status') {
        const done = change.to === 'done';
        await this.log(
          id,
          done ? 'completed' : change.from === 'done' ? 'reopened' : 'status_changed',
          actor,
          `moved status from ${this.label('status', change.from)} to ${this.label('status', change.to)}`,
          { field: 'status', fromValue: change.from, toValue: change.to },
        );
      } else if (change.field === 'assigneeIds') {
        const toIds: string[] = Array.isArray(change.to) ? change.to : [];
        const fromIds: string[] = Array.isArray(change.from) ? change.from : [];
        const toName = toIds.length ? (await this.employeeNames(toIds)).join(', ') : 'unassigned';
        const fromName = fromIds.length ? (await this.employeeNames(fromIds)).join(', ') : 'unassigned';
        await this.log(id, 'assigned', actor, `updated assignees from ${fromName} to ${toName}`, {
          field: 'assignee',
          fromValue: fromName,
          toValue: toName,
        });
        if (addedAssigneeIds.length) {
          this.notifyAssignees(saved, addedAssigneeIds, actor).catch(() => undefined);
        }
      } else if (change.field === 'assigneeId') {
        // Skip duplicate log when assigneeIds was also changed in the same save.
        if (!changes.some((c) => c.field === 'assigneeIds')) {
          const toName = change.to ? await this.employeeName(change.to) : 'unassigned';
          const fromName = change.from ? await this.employeeName(change.from) : 'unassigned';
          await this.log(id, 'assigned', actor, `reassigned from ${fromName} to ${toName}`, {
            field: 'assignee',
            fromValue: fromName,
            toValue: toName,
          });
          if (change.to) this.notifyAssignees(saved, [change.to], actor).catch(() => undefined);
        }
      } else {
        await this.log(
          id,
          'updated',
          actor,
          `changed ${TRACKED_FIELDS[change.field] || change.field} from ${this.short(change.from)} to ${this.short(change.to)}`,
          { field: change.field, fromValue: this.short(change.from), toValue: this.short(change.to) },
        );
      }
    }

    if (changes.length) {
      const fields = [
        ...new Set(
          changes.map((c) =>
            c.field === 'assigneeId' || c.field === 'assigneeIds' ? 'assignees' : TRACKED_FIELDS[c.field] || c.field,
          ),
        ),
      ];
      const status = changes.find((c) => c.field === 'status');
      const what =
        status && changes.length === 1
          ? `moved to ${this.label('status', status.to)}:`
          : `updated ${fields.join(', ')} on`;
      this.noticeAdmins(saved, actor, what, status ? 'status_changed' : 'updated');
    }

    const deadlineChanged =
      previousDeadline !== (saved.deadline ? new Date(saved.deadline).getTime() : null);
    const savedAssigneeIds = this.taskAssigneeIds(saved);
    this.notifyChanges(saved, changes, savedAssigneeIds, addedAssigneeIds, deadlineChanged, actor).catch(
      () => undefined,
    );
    const assigneesChanged =
      previousAssigneeIds.join(',') !== savedAssigneeIds.join(',');
    if (assigneesChanged || previousStatus !== saved.status || deadlineChanged) {
      await this.syncAlarmFor([...previousAssigneeIds, ...savedAssigneeIds]);
    }

    return this.getTaskDetail(id, actor);
  }

  /**
   * Kanban drag. The server picks the position: the card goes just above
   * `beforeId` (a card in the same column), or to the top of the column.
   * The whole column is renumbered in one locked transaction, so hidden cards
   * and two people dropping at once can't leave clashing or wrong positions.
   * `order` from older clients is ignored (they always meant "top").
   */
  async moveTask(id: string, status: string, _order: number, actor: TaskActor, beforeId?: string | null): Promise<any> {
    const task = await this.loadVisible(id, actor);
    const target = normalizeTaskStatus(status) || normalizeTaskStatus(task.status) || 'todo';
    if (target !== (normalizeTaskStatus(task.status) || 'todo')) {
      await this.updateTask(id, { status: target }, actor);
    }
    await this.taskRepository.manager.transaction(async (em) => {
      await em.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`task-order:${actor.companyId}:${target}`]);
      const rows: { id: string }[] = await em.query(
        `SELECT "id" FROM "task" WHERE "companyId" = $1 AND LOWER("status") = $2 AND "id" <> $3
         ORDER BY "order" ASC, "createdAt" DESC`,
        [actor.companyId, target, id],
      );
      const ids = rows.map((r) => r.id);
      const at = beforeId && isUuid(beforeId) ? ids.indexOf(beforeId) : -1;
      ids.splice(at >= 0 ? at : 0, 0, id);
      await em.query(
        `UPDATE "task" t SET "order" = v.ord - 1
           FROM unnest($1::uuid[]) WITH ORDINALITY AS v(id, ord)
          WHERE t."id" = v.id AND t."order" IS DISTINCT FROM (v.ord - 1)::int`,
        [ids],
      );
    });
    return this.getTaskDetail(id, actor);
  }

  /** Record whether an assignee accepted or declined a task (starts as 'pending'). */
  async respondToTask(
    id: string,
    rawAcceptance: string,
    actor: TaskActor,
  ): Promise<any> {
    const acceptance = String(rawAcceptance || '').trim().toLowerCase();
    if (acceptance !== 'accepted' && acceptance !== 'declined' && acceptance !== 'pending') {
      throw new BadRequestException('Acceptance must be "accepted", "declined", or "pending".');
    }
    const task = await this.loadVisible(id, actor);
    const empId = actor.employeeId;
    if (!empId || !this.taskAssigneeIds(task).includes(empId)) {
      throw new ForbiddenException('Only an assignee can accept or decline this task.');
    }

    const now = new Date().toISOString();
    const statuses = { ...(task.assigneeStatuses || {}) };
    const prev = statuses[empId] || { seenAt: null, acceptance: 'pending' as const, respondedAt: null };
    statuses[empId] = {
      seenAt: prev.seenAt || now,
      acceptance: acceptance as 'pending' | 'accepted' | 'declined',
      respondedAt: acceptance === 'pending' ? null : now,
    };
    await this.setAssigneeStatus(task.id, empId, statuses[empId]);

    await this.log(
      id,
      'updated',
      actor,
      acceptance === 'pending' ? 'reset response to pending' : `${acceptance} this task`,
      { field: 'acceptance', fromValue: prev.acceptance, toValue: acceptance },
    );
    if (acceptance !== 'pending') {
      this.noticeAdmins(task, actor, acceptance, 'updated');
      this.notifyUsers(
        task,
        [task.createdById],
        actor,
        `Task ${acceptance}`,
        `${actor.name} ${acceptance} "${task.title}".`,
      ).catch(() => undefined);
    }

    return this.getTaskDetail(id, actor);
  }

  async deleteTask(id: string, actor: TaskActor): Promise<{ success: boolean }> {
    const task = isUuid(id) ? await this.taskRepository.findOne({ where: { id } }) : null;
    if (!task || task.companyId !== actor.companyId) {
      throw new NotFoundException('Task not found');
    }
    if (!this.canEdit(task, actor)) {
      throw new ForbiddenException('You can only delete tasks you created.');
    }

    // Collect the whole subtree (subtasks of subtasks too).
    const ids = [id];
    let frontier = [id];
    while (frontier.length) {
      const children = await this.taskRepository.find({
        where: { parentTaskId: In(frontier), companyId: actor.companyId },
        select: ['id'],
      });
      frontier = children.map((c) => c.id).filter((c) => !ids.includes(c));
      ids.push(...frontier);
    }

    const doomed = await this.taskRepository.find({ where: { id: In(ids) } });

    await this.taskRepository.manager.transaction(async (em) => {
      // Timer entries keep their hours; they just stop pointing at the task.
      await em.update(TimeEntry, { taskId: In(ids) }, { taskId: null as any });
      await em.delete(TaskComment, { taskId: In(ids) });
      await em.delete(TaskActivity, { taskId: In(ids) });
      await em.delete(TaskTimeLog, { taskId: In(ids) });
      await em.delete(Task, { id: In(ids) });
    });

    if (task.parentTaskId) {
      await this.log(task.parentTaskId, 'updated', actor, `removed subtask "${task.title}"`);
    }
    this.noticeAdmins(task, actor, 'deleted task', 'deleted');
    await this.syncAlarmFor(doomed.flatMap((row) => this.taskAssigneeIds(row)));

    return { success: true };
  }

  async addComment(id: string, rawContent: string, actor: TaskActor): Promise<TaskComment> {
    const content = String(rawContent ?? '').trim();
    if (!content) throw new BadRequestException('Comment cannot be empty.');
    const task = await this.loadVisible(id, actor);

    const comment = await this.commentRepository.save(
      this.commentRepository.create(<TaskComment><any>{
        taskId: id,
        authorId: actor.userId,
        authorName: actor.name,
        content,
      }),
    );

    await this.log(id, 'commented', actor, `commented: "${this.truncate(content, 80)}"`);
    this.noticeAdmins(task, actor, 'commented on', 'commented');

    // Ping all assignees when someone else comments on their task.
    const commentAssignees = this.taskAssigneeIds(task);
    if (commentAssignees.length) {
      this.notifyAssignees(
        task,
        commentAssignees,
        actor,
        `${actor.name} commented on "${task.title}"`,
      ).catch(() => undefined);
    }
    // And the person who created it, unless they are an assignee (already told) or the author.
    this.assigneeUserIds(commentAssignees, task.companyId)
      .then((assigneeUsers) =>
        this.notifyUsers(
          task,
          [task.createdById].filter((id) => !assigneeUsers.includes(id)),
          actor,
          'New comment on your task',
          `${actor.name} commented on "${task.title}": ${this.truncate(content, 120)}`,
        ),
      )
      .catch(() => undefined);

    return comment;
  }

  async logTime(id: string, data: any, actor: TaskActor): Promise<any> {
    const task = await this.loadVisible(id, actor);

    const hours = Number(data?.hours);
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24) {
      throw new BadRequestException('Logged hours must be more than 0 and at most 24.');
    }

    const log = await this.timeLogRepository.save(
      this.timeLogRepository.create(<TaskTimeLog><any>{
        taskId: id,
        userId: actor.userId,
        userName: actor.name,
        hours,
        note: data.note || null,
        workDate: /^\d{4}-\d{2}-\d{2}$/.test(String(data.workDate || ''))
          ? data.workDate
          : new Date().toLocaleDateString('en-CA'),
      }),
    );

    await this.log(id, 'time_logged', actor, `logged ${hours}h${data.note ? ` — ${this.truncate(data.note, 60)}` : ''}`);
    this.noticeAdmins(task, actor, `logged ${hours}h on`, 'time_logged');

    return { ...log, hours: Number(log.hours) };
  }

  /**
   * Writes one assignee's entry inside `assigneeStatuses` only, so a "seen"
   * write and another person's accept/decline can't overwrite each other.
   * `onlyIfMissing` (the "seen" write) skips it once a seen time is stored.
   */
  private async setAssigneeStatus(taskId: string, employeeId: string, value: any, onlyIfMissing = false): Promise<void> {
    await this.taskRepository.query(
      `UPDATE "task" SET "assigneeStatuses" = jsonb_set(COALESCE("assigneeStatuses", '{}'::jsonb), ARRAY[$2::text], $3::jsonb, true)
        WHERE "id" = $1` + (onlyIfMissing ? ` AND COALESCE("assigneeStatuses" -> $2::text ->> 'seenAt', '') = ''` : ''),
      [taskId, employeeId, JSON.stringify(value)],
    );
  }

  // ---- visibility helpers -------------------------------------------------

  /** Only explicit team membership grants access to other tasks in a project. */
  async projectIdsForEmployee(
    employeeId: string | null,
    companyId: string,
  ): Promise<string[]> {
    if (!employeeId || !companyId) return [];
    return (await this.directProjects(employeeId, companyId)).map(p => p.id);
  }

  /** Same as projectIdsForEmployee, looked up once per request (cached on the actor). */
  private actorProjectIds(actor: TaskActor): Promise<string[]> {
    if (!actor.projectIds) {
      actor.projectIds = this.projectIdsForEmployee(actor.employeeId, actor.companyId);
      actor.projectIds.catch(() => { actor.projectIds = undefined; });
    }
    return actor.projectIds;
  }

  /** Projects whose team list holds this employee, matched in SQL (not by loading every project). */
  private async directProjects(employeeId: string | null, companyId: string): Promise<Project[]> {
    if (!employeeId || !companyId || !isUuid(employeeId)) return [];
    return this.projectRepository
      .createQueryBuilder('p')
      .select(['p.id', 'p.assignedPeople', 'p.projectName', 'p.phase', 'p.status'])
      .where('p.companyId = :companyId', { companyId })
      .andWhere(
        `(',' || LOWER(REGEXP_REPLACE(COALESCE("p"."assignedPeople", ''), '[{}" ]', '', 'g')) || ',') LIKE :member`,
        { member: `%,${employeeId.toLowerCase()},%` },
      )
      .getMany();
  }

  async myProjects(actor: TaskActor) {
    const projects = await this.directProjects(actor.employeeId, actor.companyId);
    return projects.filter(isActiveProject).map(({ id, projectName, phase, status }) => ({
      id, projectName, phase, status,
    }));
  }

  /** Loads a task in the actor's company that they are allowed to see, or throws. */
  private async loadVisible(id: string, actor: TaskActor, relations: string[] = []): Promise<Task> {
    const task = isUuid(id) ? await this.taskRepository.findOne({ where: { id }, relations }) : null;
    if (!task || task.companyId !== actor.companyId) {
      throw new NotFoundException('Task not found');
    }
    await this.assertCanView(task, actor);
    return task;
  }

  /** Creator or a privileged role: may edit every field and delete. */
  private canEdit(task: Task, actor: TaskActor): boolean {
    return actor.privileged || (!!task.createdById && task.createdById === actor.userId);
  }

  /**
   * Project, assignee and parent must belong to the actor's own company, so a
   * task can never be filed into, or handed to, someone in another company.
   */
  private async checkRefs(
    refs: {
      projectId?: string | null;
      assigneeId?: string | null;
      assigneeIds?: string[];
      parentTaskId?: string | null;
    },
    actor: TaskActor,
  ): Promise<{ parent: Task | null }> {
    if (refs.projectId) {
      const project = isUuid(refs.projectId)
        ? await this.projectRepository.findOne({ where: { id: refs.projectId } })
        : null;
      if (!project || project.companyId !== actor.companyId || !isActiveProject(project) ||
          (!actor.privileged && !(await this.actorProjectIds(actor)).includes(project.id))) {
        throw new BadRequestException('That project was not found.');
      }
    }
    const idsToCheck = [
      ...(refs.assigneeId ? [refs.assigneeId] : []),
      ...(refs.assigneeIds || []),
    ];
    const uniqueIds = [...new Set(idsToCheck)];
    if (uniqueIds.length) {
      if (!uniqueIds.every(isUuid)) throw new BadRequestException('That assignee was not found.');
      const found = await this.employeeRepository.find({ where: { id: In(uniqueIds) }, relations: ['user'] });
      const byId = new Map(found.map((e) => [e.id, e]));
      for (const aid of uniqueIds) {
        const emp = byId.get(aid);
        if (!emp || emp.companyId !== actor.companyId) {
          throw new BadRequestException('That assignee was not found.');
        }
        if (hasLeft(emp) || emp.user?.isActive === false) throw new BadRequestException('That person no longer works here. Pick someone else.');
      }
    }
    let parent: Task | null = null;
    if (refs.parentTaskId) {
      parent = isUuid(refs.parentTaskId)
        ? await this.taskRepository.findOne({ where: { id: refs.parentTaskId } })
        : null;
      if (!parent || parent.companyId !== actor.companyId) {
        throw new BadRequestException('The parent task was not found.');
      }
    }
    return { parent };
  }

  private async assertCanView(task: Task, actor: TaskActor): Promise<void> {
    if (actor.privileged) return;
    const projectIds = await this.actorProjectIds(actor);
    // A task's subtasks are listed on it, so whoever can open the task can open
    // them too. The limit only guards against a loop in old data.
    let current: Task | null = task;
    for (let depth = 0; current && depth < 10; depth++) {
      if (current.companyId !== actor.companyId) break;
      if (actor.employeeId && this.taskAssigneeIds(current).includes(actor.employeeId)) return;
      if (current.createdById && current.createdById === actor.userId) return;
      if (current.projectId && projectIds.includes(current.projectId)) return;
      current = current.parentTaskId
        ? await this.taskRepository.findOne({ where: { id: current.parentTaskId } })
        : null;
    }
    throw new ForbiddenException('You do not have access to this task.');
  }

  // ---- decoration / rollups ----------------------------------------------

  private async loadAssigneeMap(tasks: Task[]): Promise<Map<string, Employee>> {
    const ids = [...new Set(tasks.flatMap((t) => this.taskAssigneeIds(t)))].filter((id) => isUuid(id));
    const map = new Map<string, Employee>();
    if (!ids.length) return map;
    const rows = await this.employeeRepository.find({
      where: { id: In(ids), companyId: tasks[0].companyId },
      relations: ['user'],
    });
    for (const row of rows) map.set(row.id, row);
    return map;
  }

  private async decorateMany(tasks: Task[], actor?: TaskActor): Promise<any[]> {
    const map = await this.loadAssigneeMap(tasks);
    return tasks.map((t) => this.decorate(t, actor, {}, map));
  }

  private async decorateOne(
    task: Task,
    actor?: TaskActor,
    extra: Record<string, any> = {},
  ): Promise<any> {
    const map = await this.loadAssigneeMap([task]);
    return this.decorate(task, actor, extra, map);
  }

  private decorate(
    task: Task,
    actor?: TaskActor,
    extra: Record<string, any> = {},
    assigneeMap?: Map<string, Employee>,
  ): any {
    const assignee = task.assignee?.companyId === task.companyId ? task.assignee : null;
    const project = task.project?.companyId === task.companyId ? task.project : null;
    const status = normalizeTaskStatus(task.status) || 'todo';
    const deadline = task.deadline ? new Date(task.deadline) : null;
    const isDone = status === 'done';
    let daysRemaining: number | null = null;
    if (deadline && !Number.isNaN(deadline.getTime())) {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const d = new Date(deadline);
      d.setHours(0, 0, 0, 0);
      daysRemaining = Math.round((d.getTime() - today.getTime()) / 86400000);
    }
    const isOverdue = !isDone && daysRemaining !== null && daysRemaining < 0;

    const assigneeIds = this.taskAssigneeIds(task);
    const statuses = task.assigneeStatuses || {};
    const assignees = assigneeIds
      .map((id) => assigneeMap?.get(id) || (assignee?.id === id ? assignee : null))
      .filter((e): e is Employee => !!e)
      .map((e) => {
        const st = statuses[e.id];
        return {
          ...this.publicAssignee(e),
          name: e.user ? `${e.user.firstName || ''} ${e.user.lastName || ''}`.trim() : null,
          seenAt: st?.seenAt || null,
          acceptance: st?.acceptance || 'pending',
          respondedAt: st?.respondedAt || null,
        };
      });
    const firstAssignee = assignees[0] || this.publicAssignee(assignee);

    const editable = actor ? this.canEdit(task, actor) : false;
    return {
      ...task,
      assignee: firstAssignee,
      assigneeIds,
      assignees,
      project: this.publicProject(project),
      status,
      isMine: !!actor?.employeeId && assigneeIds.includes(actor.employeeId),
      // The signed-in assignee's own answer, so phone and website can offer accept/decline.
      myAcceptance:
        actor?.employeeId && assigneeIds.includes(actor.employeeId)
          ? statuses[actor.employeeId]?.acceptance || 'pending'
          : null,
      canEdit: editable,
      canDelete: editable,
      estimatedHours: task.estimatedHours != null ? Number(task.estimatedHours) : null,
      progress: task.progress ?? 0,
      assigneeName:
        firstAssignee?.name ||
        (assignee?.user
          ? `${assignee.user.firstName || ''} ${assignee.user.lastName || ''}`.trim()
          : null),
      assigneeAvatar: firstAssignee?.avatar || assignee?.avatar || null,
      projectName: project?.projectName || null,
      daysRemaining,
      isOverdue,
      ...extra,
    };
  }

  /**
   * Everyone on a task sees who it belongs to, not that person's employee file
   * (salary, address, date of birth, documents…).
   */
  private publicAssignee(e: Employee | null | undefined): any {
    if (!e) return e ?? null;
    return {
      id: e.id,
      userId: e.userId,
      avatar: e.avatar,
      status: e.status,
      user: e.user
        ? { id: e.user.id, firstName: e.user.firstName, lastName: e.user.lastName }
        : null,
    };
  }

  /** Same for the project: its name and dates, not its payments or client contacts. */
  private publicProject(p: Project | null | undefined): any {
    if (!p) return p ?? null;
    return {
      id: p.id,
      name: p.projectName,
      projectName: p.projectName,
      phase: p.phase,
      status: p.status,
      assigningDate: p.assigningDate,
      deadline: p.deadline,
    };
  }

  // ---- activity logging ---------------------------------------------------

  private async log(
    taskId: string,
    type: string,
    actor: TaskActor,
    message: string,
    extra: { field?: string; fromValue?: string; toValue?: string } = {},
  ): Promise<void> {
    try {
      await this.activityRepository.save(
        this.activityRepository.create(<TaskActivity><any>{
          taskId,
          type,
          actorId: actor.userId,
          actorName: actor.name,
          message,
          field: extra.field || null,
          fromValue: extra.fromValue ?? null,
          toValue: extra.toValue ?? null,
        }),
      );
    } catch (err) {
      // Logging must never break the operation it records.
      console.error('[TasksService] Failed to write activity:', err?.message);
    }
  }

  /**
   * Admins still hear about task activity (team choice, bd57d9f0), but only
   * one notice per action, never for their own action, and with no comment
   * text in the push. Activity rows are still written one per change by log().
   */
  private noticeAdmins(
    task: { id: string; title?: string | null },
    actor: TaskActor,
    what: string,
    activityType: string,
  ): void {
    if (!actor.companyId) return;
    const name = task.title ? ` "${this.truncate(task.title, 60)}"` : '';
    this.notificationsService
      .send({
        title: 'Task Activity',
        message: `${actor.name} ${what}${name}`,
        type: 'push',
        recipientFilter: 'admin',
        companyId: actor.companyId,
        excludeUserIds: [actor.userId],
        metadata: { type: 'TASK_ACTIVITY', activityType, taskId: task.id, actorUserId: actor.userId },
      })
      .catch(() => undefined);
  }

  private diff(
    current: Task,
    incoming: Record<string, any>,
  ): { field: string; from: any; to: any }[] {
    const changes: { field: string; from: any; to: any }[] = [];
    for (const field of Object.keys(incoming)) {
      if (!(field in TRACKED_FIELDS)) continue;
      const before = (current as any)[field];
      const after = (incoming as any)[field];
      const norm = (v: any) =>
        v == null ? '' : Array.isArray(v) ? v.join(',') : v instanceof Date ? v.toISOString() : String(v);
      if (norm(before) !== norm(after)) changes.push({ field, from: before, to: after });
    }
    return changes;
  }

  // ---- small utilities ----------------------------------------------------

  /** Names for several employees in one query, in the same order as `ids`. */
  private async employeeNames(ids: string[]): Promise<string[]> {
    const valid = [...new Set(ids.filter(isUuid))];
    const rows = valid.length
      ? await this.employeeRepository.find({ where: { id: In(valid) }, relations: ['user'] })
      : [];
    const byId = new Map(rows.map((e) => [e.id, e]));
    return ids.map((id) => {
      const emp = byId.get(id);
      return emp?.user ? `${emp.user.firstName || ''} ${emp.user.lastName || ''}`.trim() : 'someone';
    });
  }

  private async employeeName(employeeId: string): Promise<string> {
    const emp = await this.employeeRepository.findOne({
      where: { id: employeeId },
      relations: ['user'],
    });
    return emp?.user ? `${emp.user.firstName || ''} ${emp.user.lastName || ''}`.trim() : 'someone';
  }

  /** Current alarm for the signed-in user: active while any assigned task is due and not finished. */
  getMyAlarm(userId: string) {
    return this.taskAlarms.summary(userId);
  }

  private async syncAlarmFor(employeeIds: Array<string | null | undefined>): Promise<void> {
    const ids = [...new Set(employeeIds.filter((id): id is string => !!id))];
    if (!ids.length) return;
    const employees = await this.employeeRepository.find({
      where: { id: In(ids) },
      select: ['id', 'userId'],
    });
    await this.taskAlarms.onTaskChanged(employees.map((emp) => emp.userId));
  }

  private async notifyAssignees(
    task: Task,
    employeeIds: string[],
    actor: TaskActor,
    message?: string,
  ): Promise<void> {
    const ids = [...new Set(employeeIds.filter(Boolean))];
    if (!ids.length) return;
    const emps = await this.employeeRepository.find({
      where: { id: In(ids), companyId: task.companyId },
      relations: ['user'],
    });
    const recipientIds = emps
      .map((e) => e.userId)
      .filter((uid): uid is string => !!uid && uid !== actor.userId);
    if (!recipientIds.length) return;
    await this.notificationsService.send({
      title: message ? 'Task update' : 'New task assigned',
      message: message || `You were assigned "${task.title}".`,
      type: 'both',
      recipientFilter: 'custom',
      recipientIds: [...new Set(recipientIds)],
      companyId: task.companyId,
      metadata: { type: 'TASK_ASSIGNED', taskId: task.id },
    });
  }

  /** Login (user) ids of the given assignee employee ids. */
  private async assigneeUserIds(employeeIds: string[], companyId: string): Promise<string[]> {
    const ids = [...new Set(employeeIds.filter(Boolean))];
    if (!ids.length) return [];
    const emps = await this.employeeRepository.find({ where: { id: In(ids), companyId }, select: ['id', 'userId'] });
    return emps.map((e) => e.userId).filter((uid): uid is string => !!uid);
  }

  /** In-app + push to specific users about a task. Never to the person who acted. */
  private async notifyUsers(
    task: Task,
    userIds: Array<string | null | undefined>,
    actor: TaskActor,
    title: string,
    message: string,
  ): Promise<void> {
    const ids = [...new Set(userIds.filter((id): id is string => !!id && id !== actor.userId))];
    if (!ids.length || !task.companyId) return;
    await this.notificationsService.send({
      title,
      message,
      type: 'push',
      recipientFilter: 'custom',
      recipientIds: ids,
      companyId: task.companyId,
      metadata: { type: 'TASK_UPDATE', taskId: task.id, actorUserId: actor.userId },
    });
  }

  /**
   * After an edit: a new status goes to the creator and the other assignees;
   * a new due date goes to assignees who were already on the task.
   */
  private async notifyChanges(
    task: Task,
    changes: Array<{ field: string; from: any; to: any }>,
    assigneeIds: string[],
    addedAssigneeIds: string[],
    deadlineChanged: boolean,
    actor: TaskActor,
  ): Promise<void> {
    const status = changes.find((c) => c.field === 'status');
    if (status) {
      const people = [task.createdById, ...(await this.assigneeUserIds(assigneeIds, task.companyId))];
      const done = status.to === 'done';
      await this.notifyUsers(
        task,
        people,
        actor,
        done ? 'Task completed' : 'Task status changed',
        done
          ? `${actor.name} completed "${task.title}".`
          : `${actor.name} moved "${task.title}" to ${this.label('status', status.to)}.`,
      );
    }
    if (deadlineChanged) {
      const existing = assigneeIds.filter((id) => !addedAssigneeIds.includes(id));
      const due = task.deadline ? new Date(task.deadline).toDateString() : 'no due date';
      await this.notifyUsers(
        task,
        await this.assigneeUserIds(existing, task.companyId),
        actor,
        'Due date changed',
        `${actor.name} changed the due date of "${task.title}" to ${due}.`,
      );
    }
  }

  private taskAssigneeIds(task: Task): string[] {
    const fromArr = Array.isArray(task.assigneeIds)
      ? task.assigneeIds.filter((id) => typeof id === 'string' && id.trim())
      : [];
    if (fromArr.length) return [...new Set(fromArr)];
    return task.assigneeId ? [task.assigneeId] : [];
  }

  private parseAssigneeIds(assigneeIds?: any, assigneeId?: any): string[] {
    if (Array.isArray(assigneeIds)) {
      return [...new Set(assigneeIds.map((id) => String(id || '').trim()).filter(Boolean))];
    }
    if (assigneeId) {
      const clean = String(assigneeId).trim();
      return clean ? [clean] : [];
    }
    return [];
  }

  private priority(value: any): string | null {
    const p = String(value ?? '').trim().toLowerCase();
    return PRIORITIES.includes(p) ? p : null;
  }

  /** True when an incoming value would leave the stored value unchanged. */
  private sameValue(field: string, current: any, next: any): boolean {
    const norm = (v: any) => {
      if (v == null || v === '') return '';
      if (field === 'deadline' || field === 'dueDate' || field === 'startDate') {
        const d = new Date(v);
        return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleDateString('en-CA');
      }
      if (field === 'tags') return (Array.isArray(v) ? v : String(v).split(',')).map((t) => String(t).trim()).filter(Boolean).join(',');
      if (field === 'estimatedHours') return String(Number(v));
      if (field === 'priority') return String(v).toLowerCase();
      return String(v);
    };
    return norm(current) === norm(next);
  }

  private clampProgress(value: any, status: string): number {
    if (status === 'done') return 100;
    const n = Math.round(Number(value));
    if (Number.isNaN(n)) return 0;
    return Math.max(0, Math.min(100, n));
  }

  private parseDate(value: any): Date | null {
    if (!value) return null;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  private parseTags(value: any): string[] | null {
    if (!value) return null;
    const arr = Array.isArray(value) ? value : String(value).split(',');
    const clean = arr.map((t) => String(t).trim()).filter(Boolean);
    return clean.length ? clean : null;
  }

  private label(field: string, value: any): string {
    if (field === 'status') {
      const map: Record<string, string> = {
        todo: 'To do',
        'in-progress': 'In progress',
        review: 'In review',
        done: 'Done',
      };
      return map[value] || value || '—';
    }
    return value ?? '—';
  }

  private short(value: any): string {
    if (value == null || value === '') return '—';
    if (value instanceof Date) return value.toLocaleDateString('en-CA');
    if (Array.isArray(value)) return value.join(', ') || '—';
    return this.truncate(String(value), 40);
  }

  private truncate(text: string, max: number): string {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    return t.length > max ? `${t.slice(0, max)}…` : t;
  }
}
