import {
  Injectable,
  NotFoundException,
  UnauthorizedException,
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ILike, In, MoreThanOrEqual, Repository } from 'typeorm';
import { createHash, randomBytes } from 'crypto';
import { ConnectorToken } from './connector-token.entity';
import { ConnectorPolicy, ConnectorAuditLog } from './connector-extras.entity';
import { Project } from '../projects/entities/project.entity';
import { Employee } from '../employees/employee.entity';
import { Attendance } from '../attendance/attendance.entity';
import { Leave } from '../leaves/leave.entity';
import { Expense } from '../finance/entities/expense.entity';
import { UserService } from '../users/user.service';
import { NotificationsService } from '../notifications/notifications.service';
import { HrContext } from '../hr/hr.common';
import { AbilityFactory, Action } from '../access-control/ability.factory';
import { hasLeft, normalizeTaskStatus, TaskActor, TasksService } from '../projects/tasks.service';
import { isActiveProject } from '../projects/projects.service';
import { isCompanyAdmin, isPlatformAdmin, rolesInCompany } from '../../common/platform';
import { subscriptionState } from '../../common/plans';

/** The person behind a token, as they stand right now. */
interface TokenOwner {
  user: any;
  actor: TaskActor;
  scopes: string[];
}

const MAX_EXPIRY_DAYS = 3650;
const WRITE_TOOLS = new Set(['create_task', 'update_task']);

export interface ConnectorScopeDef {
  key: string;
  label: string;
  description: string;
}

export const CONNECTOR_SCOPES: ConnectorScopeDef[] = [
  { key: 'tasks:read', label: 'Read Tasks', description: 'List, search, and inspect tasks & subtasks' },
  { key: 'tasks:write', label: 'Write Tasks', description: 'Create tasks, change status, assign employees, update progress' },
  { key: 'projects:read', label: 'Read Projects', description: 'List and view company projects' },
  { key: 'employees:read', label: 'Read Employees', description: 'List employees and team directory' },
  { key: 'attendance:read', label: 'Read Attendance', description: 'View recent attendance check-in/out records' },
  { key: 'leaves:read', label: 'Read Leaves', description: 'View employee leave requests' },
  { key: 'finance:read', label: 'Read Finance', description: 'View expenses and finance summary' },
];

const VALID_SCOPES = new Set(CONNECTOR_SCOPES.map((s) => s.key));

@Injectable()
export class ConnectorsService {
  constructor(
    @InjectRepository(ConnectorToken)
    private readonly tokenRepo: Repository<ConnectorToken>,
    @InjectRepository(ConnectorPolicy)
    private readonly policyRepo: Repository<ConnectorPolicy>,
    @InjectRepository(ConnectorAuditLog)
    private readonly auditRepo: Repository<ConnectorAuditLog>,
    @InjectRepository(Project)
    private readonly projectRepo: Repository<Project>,
    @InjectRepository(Employee)
    private readonly employeeRepo: Repository<Employee>,
    @InjectRepository(Attendance)
    private readonly attendanceRepo: Repository<Attendance>,
    @InjectRepository(Leave)
    private readonly leaveRepo: Repository<Leave>,
    @InjectRepository(Expense)
    private readonly expenseRepo: Repository<Expense>,
    private readonly users: UserService,
    private readonly tasks: TasksService,
    private readonly abilities: AbilityFactory,
    private readonly hrContext: HrContext,
    private readonly notifications: NotificationsService,
  ) {}

  /** In-app notice (bell + push) to these users of the company; never the actor, never nobody. */
  private notify(companyId: string, userIds: string[], actorId: string | null, title: string, message: string, type: string, extra: Record<string, any> = {}) {
    const ids = [...new Set(userIds.filter((id) => id && id !== actorId))];
    if (!ids.length) return;
    this.notifications
      .send({
        title,
        message,
        type: 'realtime',
        recipientFilter: 'custom',
        recipientIds: ids,
        companyId,
        sentById: actorId || undefined,
        excludeUserIds: actorId ? [actorId] : undefined,
        metadata: { type, ...extra },
      })
      .catch(() => undefined);
  }

  /** Company admins hear about a token waiting for them. */
  private async notifyAdminsOfRequest(companyId: string, token: ConnectorToken, actorId: string | null, what: string) {
    try {
      const admins = await this.users.findCompanyAdmins(companyId);
      this.notify(
        companyId,
        admins.map((u) => u.id),
        actorId,
        'API token waiting for approval',
        `${token.createdByName || 'An employee'} ${what} "${token.name}". Approve or reject it on the Connectors page.`,
        'CONNECTOR_TOKEN_REQUEST',
        { tokenId: token.id },
      );
    } catch {
      // never fail the request for a notice
    }
  }

  private hashToken(raw: string): string {
    return createHash('sha256').update(raw).digest('hex');
  }

  private sanitizeScopes(scopes: unknown): string[] {
    if (!Array.isArray(scopes)) return [];
    return [...new Set(scopes.map((s) => String(s).trim()).filter((s) => VALID_SCOPES.has(s)))];
  }

  /** May this person do it for the whole company, not just for their own records? */
  private canForAll(user: any, action: Action, subject: string): boolean {
    return this.abilities
      .createForUser(user)
      .rulesFor(action, subject)
      .some((rule) => !rule.inverted && !rule.conditions);
  }

  /** Which lists show the whole company to this person, as on the app's own screens. */
  private reach(user: any) {
    const hr = this.canForAll(user, Action.Update, 'employee');
    return {
      hr,
      attendance: this.hrContext.seesAllRecords(user, 'attendance'),
      leaves: this.hrContext.seesAllRecords(user, 'leave'),
      projects: this.canForAll(user, Action.Read, 'project'),
      finance: this.canForAll(user, Action.Read, 'expense'),
    };
  }

  /** The scopes this person may put on a token, described the way they apply to them. */
  scopesFor(user: any): ConnectorScopeDef[] {
    const reach = this.reach(user);
    const createsTasks = this.canForAll(user, Action.Create, 'task');
    const own: Record<string, string> = {
      'tasks:write': createsTasks ? '' : 'Update status and progress on tasks you can see',
      'projects:read': reach.projects ? '' : 'List the projects you are on',
      'attendance:read': reach.attendance ? '' : "View your own check-in/out records, and your direct team's if you manage one",
      'leaves:read': reach.leaves ? '' : "View your own leave requests, and your direct team's if you manage one",
    };
    return CONNECTOR_SCOPES.filter((s) => s.key !== 'finance:read' || reach.finance).map((s) => ({
      ...s,
      description: own[s.key] || s.description,
    }));
  }

  private assertMayGrant(user: any, scopes: string[]) {
    const allowed = new Set(this.scopesFor(user).map((s) => s.key));
    const denied = scopes.filter((s) => !allowed.has(s));
    if (denied.length) {
      throw new ForbiddenException(`Your role does not give you access to: ${denied.join(', ')}.`);
    }
  }

  /**
   * Loads the token's owner fresh, so a token can never do more than its owner
   * can today and stops when they leave, are deactivated or change company.
   */
  private async ownerOf(token: ConnectorToken): Promise<TokenOwner> {
    const user: any = token.createdByUserId ? await this.users.findById(token.createdByUserId) : null;
    if (!user || user.isActive === false) {
      throw new UnauthorizedException('The owner of this token no longer has an active account.');
    }
    const company = [user.company, ...(user.companies || [])].find((c) => c?.id === token.companyId);
    const records = await this.employeeRepo.find({ where: { userId: user.id, companyId: token.companyId } });
    if (!company || (records.length && records.every(hasLeft))) {
      throw new UnauthorizedException('The owner of this token no longer works in this company.');
    }
    if (company.status === 'blocked' || company.isDeleted) {
      throw new UnauthorizedException('This workspace has been suspended.');
    }
    user.company = company;
    // Loaded fresh, so the user carries every company's roles: keep only the
    // ones that count in the token's company before working out its reach.
    user.roles = rolesInCompany(user, token.companyId);
    const allowed = new Set(this.scopesFor(user).map((s) => s.key));
    return {
      user,
      actor: await this.tasks.resolveActor(user),
      scopes: (token.permissions || []).filter((s) => allowed.has(s)),
    };
  }

  /** The scopes that work on this token right now. */
  async activeScopes(token: ConnectorToken): Promise<string[]> {
    return (await this.ownerOf(token)).scopes;
  }

  /** Admin of the active company only (shared company-scoped check), or a platform admin. */
  private isCompanyAdminUser(user: any): boolean {
    return isCompanyAdmin(user);
  }

  private getUserDisplayName(user: any): string {
    const full = `${user?.firstName || ''} ${user?.lastName || ''}`.trim();
    return full || user?.name || user?.email || 'User';
  }

  private todayDateStr(): string {
    return new Date().toISOString().slice(0, 10);
  }

  private toDto(t: ConnectorToken) {
    const today = this.todayDateStr();
    const todayUsageCount = t.lastUsageDate === today ? t.todayUsageCount || 0 : 0;
    return {
      id: t.id,
      name: t.name,
      prefix: t.prefix,
      permissions: t.permissions || [],
      isActive: t.isActive,
      approvalStatus: t.approvalStatus || 'approved',
      createdByUserId: t.createdByUserId,
      createdByName: t.createdByName || null,
      dailyLimit: t.dailyLimit ?? 500,
      todayUsageCount,
      totalUsageCount: t.totalUsageCount ?? 0,
      expiresAt: t.expiresAt ? t.expiresAt.toISOString() : null,
      lastUsedAt: t.lastUsedAt ? t.lastUsedAt.toISOString() : null,
      createdAt: t.createdAt.toISOString(),
    };
  }

  async getPolicy(companyId: string, user?: any) {
    let policy = await this.policyRepo.findOne({ where: { companyId } });
    if (!policy) {
      policy = this.policyRepo.create({
        companyId,
        allowEmployeeTokens: true,
        requireAdminApproval: true,
        defaultDailyLimit: 500,
      });
      policy = await this.policyRepo.save(policy);
    }
    return {
      allowEmployeeTokens: policy.allowEmployeeTokens,
      requireAdminApproval: policy.requireAdminApproval,
      defaultDailyLimit: policy.defaultDailyLimit,
      // Lets the page show admin controls to exactly the people the API accepts.
      ...(user ? { canManage: this.isCompanyAdminUser(user) } : {}),
    };
  }

  async updatePolicy(
    companyId: string,
    user: any,
    body: { allowEmployeeTokens?: boolean; requireAdminApproval?: boolean; defaultDailyLimit?: number },
  ) {
    if (!this.isCompanyAdminUser(user)) {
      throw new ForbiddenException('Only company administrators can update connector policy.');
    }
    let policy = await this.policyRepo.findOne({ where: { companyId } });
    if (!policy) {
      policy = this.policyRepo.create({ companyId });
    }
    if (body.allowEmployeeTokens !== undefined) {
      policy.allowEmployeeTokens = Boolean(body.allowEmployeeTokens);
    }
    if (body.requireAdminApproval !== undefined) {
      policy.requireAdminApproval = Boolean(body.requireAdminApproval);
    }
    if (body.defaultDailyLimit !== undefined) {
      const parsed = Math.max(0, Math.min(100000, Number(body.defaultDailyLimit) || 0));
      policy.defaultDailyLimit = parsed;
    }
    const saved = await this.policyRepo.save(policy);
    return {
      allowEmployeeTokens: saved.allowEmployeeTokens,
      requireAdminApproval: saved.requireAdminApproval,
      defaultDailyLimit: saved.defaultDailyLimit,
      canManage: true,
    };
  }

  async listTokens(companyId: string, user: any) {
    const isAdmin = this.isCompanyAdminUser(user);
    const where: any = isAdmin ? { companyId } : { companyId, createdByUserId: user?.id };
    const rows = await this.tokenRepo.find({
      where,
      order: { createdAt: 'DESC' },
    });
    return rows.map((r) => this.toDto(r));
  }

  async createToken(
    companyId: string,
    user: any,
    body: { name?: string; permissions?: string[]; expiresInDays?: number | null; dailyLimit?: number },
  ) {
    const isAdmin = this.isCompanyAdminUser(user);
    const policy = await this.getPolicy(companyId);

    if (!isAdmin && !policy.allowEmployeeTokens) {
      throw new ForbiddenException('Company administrator has disabled employee token generation.');
    }

    const name = String(body?.name || '').trim().slice(0, 120);
    if (!name) throw new BadRequestException('Token name is required.');
    const permissions = this.sanitizeScopes(body?.permissions);
    if (!permissions.length) throw new BadRequestException('Select at least one permission scope.');
    this.assertMayGrant(user, permissions);

    const rawToken = `df_live_${randomBytes(24).toString('hex')}`;
    const prefix = rawToken.slice(0, 14);
    const tokenHash = this.hashToken(rawToken);
    const askedDays = Number(body?.expiresInDays);
    const days = askedDays > 0 ? Math.min(askedDays, MAX_EXPIRY_DAYS) : null;
    const expiresAt = days ? new Date(Date.now() + days * 86_400_000) : null;

    const needsApproval = !isAdmin && policy.requireAdminApproval;
    const dailyLimit =
      isAdmin && body?.dailyLimit !== undefined
        ? Math.max(0, Number(body.dailyLimit) || 0)
        : policy.defaultDailyLimit;

    const entity = this.tokenRepo.create({
      companyId,
      createdByUserId: user?.id || null,
      createdByName: this.getUserDisplayName(user),
      name,
      prefix,
      tokenHash,
      permissions,
      isActive: !needsApproval,
      approvalStatus: needsApproval ? 'pending' : 'approved',
      approvedByUserId: needsApproval ? null : user?.id || null,
      dailyLimit,
      todayUsageCount: 0,
      lastUsageDate: this.todayDateStr(),
      totalUsageCount: 0,
      expiresAt,
    });
    const saved = await this.tokenRepo.save(entity);

    await this.recordAudit({
      companyId,
      tokenId: saved.id,
      tokenName: saved.name,
      actorUserId: user?.id || null,
      actorName: saved.createdByName,
      toolName: 'token.create',
      summary: needsApproval
        ? `${saved.createdByName} requested token "${saved.name}" (pending admin approval)`
        : `${saved.createdByName} created token "${saved.name}"`,
      status: 'success',
    });
    if (needsApproval) {
      await this.notifyAdminsOfRequest(companyId, saved, user?.id || null, 'asked for the API token');
    }

    return { ...this.toDto(saved), token: rawToken };
  }

  async updateToken(
    companyId: string,
    user: any,
    id: string,
    body: {
      name?: string;
      permissions?: string[];
      isActive?: boolean;
      approvalStatus?: 'approved' | 'rejected';
      dailyLimit?: number;
    },
  ) {
    const isAdmin = this.isCompanyAdminUser(user);
    const existing = await this.tokenRepo.findOne({ where: { id, companyId } });
    if (!existing) throw new NotFoundException('Token not found.');

    if (!isAdmin && existing.createdByUserId !== user?.id) {
      throw new ForbiddenException('You can only manage your own connector tokens.');
    }

    if (body.name !== undefined && String(body.name).trim()) {
      existing.name = String(body.name).trim().slice(0, 120);
    }
    if (body.permissions !== undefined) {
      const scopes = this.sanitizeScopes(body.permissions);
      if (!scopes.length) throw new BadRequestException('Select at least one permission scope.');
      if (existing.createdByUserId === user?.id) this.assertMayGrant(user, scopes);
      const added = scopes.filter((s) => !(existing.permissions || []).includes(s));
      existing.permissions = scopes;
      // The admin approved the old list. Adding to it needs a new approval;
      // removing from it does not.
      if (
        added.length &&
        !isAdmin &&
        existing.approvalStatus === 'approved' &&
        (await this.getPolicy(companyId)).requireAdminApproval
      ) {
        existing.approvalStatus = 'pending';
        existing.approvedByUserId = null;
        existing.isActive = false;
        await this.recordAudit({
          companyId,
          tokenId: existing.id,
          tokenName: existing.name,
          actorUserId: user?.id || null,
          actorName: this.getUserDisplayName(user),
          toolName: 'token.scopes',
          summary: `${this.getUserDisplayName(user)} asked to add ${added.join(', ')} to token "${existing.name}" (pending admin approval)`,
          status: 'success',
        });
        await this.notifyAdminsOfRequest(companyId, existing, user?.id || null, `asked to add ${added.join(', ')} to the API token`);
      }
    }

    if (body.approvalStatus !== undefined) {
      if (!isAdmin) throw new ForbiddenException('Only company administrators can approve or reject tokens.');
      if (!['approved', 'rejected'].includes(body.approvalStatus)) {
        throw new BadRequestException('Invalid approval status.');
      }
      existing.approvalStatus = body.approvalStatus;
      existing.approvedByUserId = user?.id || null;
      existing.isActive = body.approvalStatus === 'approved';
      await this.recordAudit({
        companyId,
        tokenId: existing.id,
        tokenName: existing.name,
        actorUserId: user?.id || null,
        actorName: this.getUserDisplayName(user),
        toolName: `token.${body.approvalStatus}`,
        summary: `${this.getUserDisplayName(user)} ${body.approvalStatus} token "${existing.name}" (requested by ${existing.createdByName || 'employee'})`,
        status: 'success',
      });
      if (existing.createdByUserId) {
        this.notify(
          companyId,
          [existing.createdByUserId],
          user?.id || null,
          body.approvalStatus === 'approved' ? 'API token approved' : 'API token rejected',
          body.approvalStatus === 'approved'
            ? `Your API token "${existing.name}" was approved and works now.`
            : `Your API token "${existing.name}" was rejected by ${this.getUserDisplayName(user)}.`,
          'CONNECTOR_TOKEN_DECISION',
          { tokenId: existing.id, status: body.approvalStatus },
        );
      }
    }

    if (body.dailyLimit !== undefined) {
      if (!isAdmin) throw new ForbiddenException('Only company administrators can change daily limits.');
      existing.dailyLimit = Math.max(0, Number(body.dailyLimit) || 0);
    }

    if (body.isActive !== undefined) {
      if (body.isActive && existing.approvalStatus !== 'approved') {
        throw new ForbiddenException('Pending or rejected tokens cannot be activated until approved by an admin.');
      }
      existing.isActive = Boolean(body.isActive);
    }

    const saved = await this.tokenRepo.save(existing);
    return this.toDto(saved);
  }

  async revokeToken(companyId: string, user: any, id: string) {
    const isAdmin = this.isCompanyAdminUser(user);
    const existing = await this.tokenRepo.findOne({ where: { id, companyId } });
    if (!existing) throw new NotFoundException('Token not found.');
    if (!isAdmin && existing.createdByUserId !== user?.id) {
      throw new ForbiddenException('You can only revoke your own connector tokens.');
    }
    await this.recordAudit({
      companyId,
      tokenId: existing.id,
      tokenName: existing.name,
      actorUserId: user?.id || null,
      actorName: this.getUserDisplayName(user),
      toolName: 'token.revoke',
      summary: `${this.getUserDisplayName(user)} revoked token "${existing.name}"`,
      status: 'success',
    });
    await this.tokenRepo.remove(existing);
    return { ok: true };
  }

  async listAuditLogs(companyId: string, user: any) {
    const isAdmin = this.isCompanyAdminUser(user);
    const where: any = isAdmin ? { companyId } : { companyId, actorUserId: user?.id };
    const logs = await this.auditRepo.find({
      where,
      order: { createdAt: 'DESC' },
      take: 100,
    });
    return logs.map((l) => ({
      id: l.id,
      tokenId: l.tokenId,
      tokenName: l.tokenName,
      actorUserId: l.actorUserId,
      actorName: l.actorName,
      toolName: l.toolName,
      summary: l.summary,
      status: l.status,
      createdAt: l.createdAt.toISOString(),
    }));
  }

  private async recordAudit(entry: {
    companyId: string;
    tokenId: string | null;
    tokenName: string;
    actorUserId: string | null;
    actorName: string | null;
    toolName: string;
    summary: string;
    status: 'success' | 'error' | 'rate_limited';
  }) {
    try {
      await this.auditRepo.save(this.auditRepo.create(entry));
    } catch {
      // Never fail primary request due to audit log write
    }
  }

  async authenticateRawToken(rawToken: string): Promise<ConnectorToken> {
    const clean = String(rawToken || '').trim();
    if (!clean.startsWith('df_live_')) {
      throw new UnauthorizedException('Invalid DashFlow connector token.');
    }
    const token = await this.tokenRepo.findOne({ where: { tokenHash: this.hashToken(clean) } });
    if (!token) {
      throw new UnauthorizedException('Connector token is invalid.');
    }
    if (token.approvalStatus !== 'approved') {
      throw new UnauthorizedException('Connector token is pending company administrator approval.');
    }
    if (!token.isActive) {
      throw new UnauthorizedException('Connector token is paused.');
    }
    if (token.expiresAt && token.expiresAt.getTime() < Date.now()) {
      throw new UnauthorizedException('Connector token has expired.');
    }

    const today = this.todayDateStr();
    // Count and check in one statement, so parallel requests cannot slip past the limit.
    const counted = await this.tokenRepo
      .createQueryBuilder()
      .update(ConnectorToken)
      .set({
        todayUsageCount: () => `CASE WHEN "lastUsageDate" = :today THEN "todayUsageCount" + 1 ELSE 1 END`,
        totalUsageCount: () => `"totalUsageCount" + 1`,
        lastUsageDate: today,
        lastUsedAt: new Date(),
      })
      .where('id = :id', { id: token.id })
      .andWhere(
        `("dailyLimit" <= 0 OR "lastUsageDate" IS NULL OR "lastUsageDate" <> :today OR "todayUsageCount" < "dailyLimit")`,
      )
      .setParameter('today', today)
      .execute();

    if (!counted.affected) {
      // One line a day is enough; a retrying client would otherwise flood the log.
      const noted = await this.auditRepo.count({
        where: {
          tokenId: token.id,
          status: 'rate_limited',
          createdAt: MoreThanOrEqual(new Date(`${today}T00:00:00Z`)),
        },
      });
      if (!noted) {
        await this.recordAudit({
          companyId: token.companyId,
          tokenId: token.id,
          tokenName: token.name,
          actorUserId: token.createdByUserId,
          actorName: token.createdByName,
          toolName: 'rate_limit',
          summary: `Blocked "${token.name}" (${token.createdByName || 'User'}) — daily limit ${token.dailyLimit} reached`,
          status: 'rate_limited',
        });
      }
      throw new HttpException(
        `Daily request limit (${token.dailyLimit}) reached for this token.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return token;
  }

  getMcpToolsForPermissions(permissions: string[]) {
    const has = (p: string) => permissions.includes(p);
    const tools: Array<{ name: string; description: string; scope: string; inputSchema: Record<string, any> }> = [];

    if (has('tasks:read')) {
      tools.push(
        {
          name: 'list_tasks',
          description: 'List tasks for the workspace, optionally filtered by status, assigneeId, projectId, or priority.',
          scope: 'tasks:read',
          inputSchema: {
            type: 'object',
            properties: {
              status: { type: 'string', description: 'Status slug (e.g. todo, in-progress, review, done, or custom status)' },
              assigneeId: { type: 'string', description: 'Employee UUID to filter by' },
              projectId: { type: 'string', description: 'Project UUID to filter by' },
              priority: { type: 'string', enum: ['low', 'medium', 'high', 'urgent'] },
              limit: { type: 'number', description: 'Max tasks to return (default 30)' },
            },
          },
        },
        {
          name: 'get_task',
          description: 'Get details of a single task by ID.',
          scope: 'tasks:read',
          inputSchema: {
            type: 'object',
            properties: { id: { type: 'string' } },
            required: ['id'],
          },
        },
      );
    }

    if (has('tasks:write')) {
      tools.push(
        {
          name: 'create_task',
          description: 'Create a new task in DashFlow.',
          scope: 'tasks:write',
          inputSchema: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              description: { type: 'string' },
              status: { type: 'string', description: 'Defaults to todo' },
              priority: { type: 'string', enum: ['low', 'medium', 'high', 'urgent'] },
              assigneeId: { type: 'string' },
              projectId: { type: 'string' },
              parentTaskId: { type: 'string', description: 'Optional parent task UUID to create a subtask' },
              deadline: { type: 'string', description: 'ISO date string YYYY-MM-DD' },
            },
            required: ['title'],
          },
        },
        {
          name: 'update_task',
          description: 'Update task status, priority, assigneeId, title, or progress.',
          scope: 'tasks:write',
          inputSchema: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              description: { type: 'string' },
              status: { type: 'string' },
              priority: { type: 'string', enum: ['low', 'medium', 'high', 'urgent'] },
              assigneeId: { type: 'string' },
              progress: { type: 'number' },
            },
            required: ['id'],
          },
        },
      );
    }

    if (has('projects:read')) {
      tools.push({
        name: 'list_projects',
        description: 'List projects in the company workspace.',
        scope: 'projects:read',
        inputSchema: { type: 'object', properties: {} },
      });
    }

    if (has('employees:read')) {
      tools.push({
        name: 'list_employees',
        description: 'List employees in the company with their IDs, names, emails, and designations.',
        scope: 'employees:read',
        inputSchema: { type: 'object', properties: { limit: { type: 'number' } } },
      });
    }

    if (has('attendance:read')) {
      tools.push({
        name: 'list_attendance',
        description: 'List the recent attendance records the token owner may see.',
        scope: 'attendance:read',
        inputSchema: { type: 'object', properties: { limit: { type: 'number' } } },
      });
    }

    if (has('leaves:read')) {
      tools.push({
        name: 'list_leaves',
        description: 'List the recent leave requests the token owner may see.',
        scope: 'leaves:read',
        inputSchema: { type: 'object', properties: { status: { type: 'string' }, limit: { type: 'number' } } },
      });
    }

    if (has('finance:read')) {
      tools.push({
        name: 'list_expenses',
        description: 'List recent company expenses.',
        scope: 'finance:read',
        inputSchema: { type: 'object', properties: { limit: { type: 'number' } } },
      });
    }

    return tools;
  }

  async executeMcpTool(token: ConnectorToken, toolName: string, args: Record<string, any> = {}) {
    const owner = await this.ownerOf(token);
    const allowed = this.getMcpToolsForPermissions(owner.scopes);
    const tool = allowed.find((t) => t.name === toolName);
    if (!tool) {
      await this.recordAudit({
        companyId: token.companyId,
        tokenId: token.id,
        tokenName: token.name,
        actorUserId: token.createdByUserId,
        actorName: token.createdByName,
        toolName: String(toolName).slice(0, 80),
        summary: `Denied "${toolName}" for ${token.createdByName || 'User'} via "${token.name}" (missing scope)`,
        status: 'error',
      });
      throw new UnauthorizedException(`Token does not have permission for tool "${toolName}".`);
    }

    try {
      if (WRITE_TOOLS.has(toolName) && !isPlatformAdmin(owner.user) && subscriptionState(owner.user.company).locked) {
        throw new ForbiddenException('The subscription has ended, so this workspace is read-only.');
      }
      const result: any = await this.runMcpTool(token, owner, toolName, args || {});
      const actor = token.createdByName || 'User';
      let summary = `${actor} ran ${toolName} via "${token.name}"`;
      if (toolName === 'create_task' && result?.title) {
        summary = `${actor} created task "${result.title}" (${result.status}) via "${token.name}"`;
      } else if (toolName === 'update_task' && result?.title) {
        summary = `${actor} updated task "${result.title}" (status: ${result.status}, progress: ${result.progress}%) via "${token.name}"`;
      }
      await this.recordAudit({
        companyId: token.companyId,
        tokenId: token.id,
        tokenName: token.name,
        actorUserId: token.createdByUserId,
        actorName: token.createdByName,
        toolName,
        summary,
        status: 'success',
      });
      return result;
    } catch (err: any) {
      await this.recordAudit({
        companyId: token.companyId,
        tokenId: token.id,
        tokenName: token.name,
        actorUserId: token.createdByUserId,
        actorName: token.createdByName,
        toolName,
        summary: `${token.createdByName || 'User'} failed ${toolName} via "${token.name}": ${err?.message || 'Error'}`,
        status: 'error',
      });
      throw err;
    }
  }

  /** The task fields a connected tool gets. */
  private taskView(t: any) {
    return {
      id: t.id,
      title: t.title,
      description: t.description || null,
      status: t.status,
      priority: t.priority,
      progress: t.progress,
      assigneeId: t.assigneeId,
      assigneeName: t.assigneeName ?? null,
      projectId: t.projectId,
      projectName: t.projectName ?? null,
      deadline: t.deadline,
      canEdit: t.canEdit,
    };
  }

  private async runMcpTool(
    token: ConnectorToken,
    owner: TokenOwner,
    toolName: string,
    args: Record<string, any>,
  ) {
    const companyId = token.companyId;
    const { actor } = owner;
    const reach = this.reach(owner.user);
    const limit = Math.min(100, Math.max(1, Number(args.limit) || 30));

    switch (toolName) {
      case 'list_tasks': {
        const rows = await this.tasks.findTasks(actor, {
          projectId: args.projectId ? String(args.projectId) : undefined,
          assigneeId: args.assigneeId ? String(args.assigneeId) : undefined,
        });
        const status = args.status ? normalizeTaskStatus(args.status) : null;
        const priority = args.priority ? String(args.priority).toLowerCase() : null;
        return rows
          .filter((t) => (!status || t.status === status) && (!priority || t.priority === priority))
          .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
          .slice(0, limit)
          .map((t) => this.taskView(t));
      }
      case 'get_task': {
        const task = await this.tasks.getTaskDetail(String(args.id), actor);
        return {
          ...this.taskView(task),
          startDate: task.startDate,
          estimatedHours: task.estimatedHours,
          tags: task.tags,
          createdByName: task.createdByName,
          subtasks: task.subtasks.map((t: any) => this.taskView(t)),
          comments: task.comments.map((c: any) => ({
            author: c.authorName,
            content: c.content,
            createdAt: c.createdAt,
          })),
        };
      }
      case 'create_task': {
        const { title, description, status, priority, assigneeId, projectId, parentTaskId, deadline } = args;
        return this.taskView(
          await this.tasks.createTask(
            { title, description, status, priority, assigneeId, projectId, parentTaskId, deadline },
            actor,
          ),
        );
      }
      case 'update_task': {
        const changes: Record<string, any> = {};
        for (const key of ['title', 'description', 'status', 'priority', 'assigneeId', 'progress']) {
          if (args[key] !== undefined) changes[key] = args[key];
        }
        return this.taskView(await this.tasks.updateTask(String(args.id), changes, actor));
      }
      case 'list_projects': {
        const mine = reach.projects
          ? null
          : new Set(await this.tasks.projectIdsForEmployee(actor.employeeId, companyId));
        if (mine && !mine.size) return [];
        const includeInactive = Boolean(args?.includeInactive);
        // Filter and cap in SQL; the active check needs the row, so read a
        // bounded batch when inactive ones must be skipped.
        const projects = await this.projectRepo.find({
          where: { companyId, ...(mine ? { id: In([...mine]) } : {}) },
          order: { createdAt: 'DESC' },
          take: includeInactive ? limit : 500,
        });
        return projects
          .filter((p) => (includeInactive || isActiveProject(p)) && (!mine || mine.has(p.id)))
          .slice(0, limit)
          .map((p) => ({
            id: p.id,
            name: p.projectName,
            description: p.description,
            clientName: p.clientName,
            phase: p.phase,
            status: p.status,
            assigningDate: p.assigningDate,
            deadline: p.deadline,
            // Money only for people who see the Projects page itself.
            ...(reach.projects ? { totalPayment: p.totalPayment, paymentReceived: p.paymentReceived } : {}),
          }));
      }
      case 'list_employees': {
        const emps = await this.employeeRepo.find({
          where: { companyId, isDeleted: false },
          relations: ['user', 'designation'],
          order: { createdAt: 'ASC' },
          // HR sees everyone, so the cap is exact; others skip people who left.
          take: reach.hr ? limit : 500,
        });
        return emps
          .filter((e) => reach.hr || (!hasLeft(e) && e.user?.isActive !== false))
          .slice(0, limit)
          .map((e) => ({
            id: e.id,
            name: `${e.user?.firstName || ''} ${e.user?.lastName || ''}`.trim() || 'Unnamed',
            email: e.user?.email || null,
            designation: e.designation?.name || null,
            ...(reach.hr ? { status: e.status } : {}),
          }));
      }
      case 'list_attendance': {
        const { employeeIds } = await this.hrContext.recordScope(owner.user, 'attendance', companyId);
        const records = await this.attendanceRepo.find({
          where: { employee: { companyId, ...(employeeIds ? { id: In(employeeIds) } : {}) } },
          relations: ['employee', 'employee.user'],
          order: { date: 'DESC' },
          take: limit,
        });
        return records.map((r) => ({
          id: r.id,
          employeeId: r.employeeId,
          employeeName: `${r.employee?.user?.firstName || ''} ${r.employee?.user?.lastName || ''}`.trim() || 'Unnamed',
          date: r.date,
          status: r.status,
          checkInTime: r.checkInTime,
          checkOutTime: r.checkOutTime,
          workHours: r.workHours,
        }));
      }
      case 'list_leaves': {
        const { employeeIds } = await this.hrContext.recordScope(owner.user, 'leave', companyId);
        const rows = await this.leaveRepo.find({
          where: {
            employee: { companyId, ...(employeeIds ? { id: In(employeeIds) } : {}) },
            ...(args.status ? { status: ILike(String(args.status)) } : {}),
          },
          relations: ['employee', 'employee.user'],
          order: { createdAt: 'DESC' },
          take: limit,
        });
        return rows.map((l) => ({
          id: l.id,
          employeeId: l.employeeId,
          employeeName: `${l.employee?.user?.firstName || ''} ${l.employee?.user?.lastName || ''}`.trim() || 'Unnamed',
          type: l.type,
          startDate: l.startDate,
          endDate: l.endDate,
          status: l.status,
          reason: l.reason,
        }));
      }
      case 'list_expenses': {
        const rows = await this.expenseRepo.find({ where: { companyId }, order: { createdAt: 'DESC' }, take: limit });
        // A small view, like the other tools (no attachments or internal ids).
        return rows.map((e) => ({
          id: e.id,
          title: e.title,
          description: e.description || null,
          amount: e.amount,
          currency: e.currency,
          category: e.category,
          type: e.type,
          status: e.status,
          date: e.date,
          isClaim: e.isClaim,
          employeeId: e.employeeId || null,
        }));
      }
      default:
        throw new BadRequestException(`Unknown tool "${toolName}".`);
    }
  }
}
