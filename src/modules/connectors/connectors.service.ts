import { Injectable, NotFoundException, UnauthorizedException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { createHash, randomBytes } from 'crypto';
import { ConnectorToken } from './connector-token.entity';
import { Task } from '../projects/entities/task.entity';
import { Project } from '../projects/entities/project.entity';
import { Employee } from '../employees/employee.entity';
import { Attendance } from '../attendance/attendance.entity';
import { Leave } from '../leaves/leave.entity';
import { Expense } from '../finance/entities/expense.entity';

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
    @InjectRepository(Task)
    private readonly taskRepo: Repository<Task>,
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
  ) {}

  private hashToken(raw: string): string {
    return createHash('sha256').update(raw).digest('hex');
  }

  private sanitizeScopes(scopes: unknown): string[] {
    if (!Array.isArray(scopes)) return [];
    return [...new Set(scopes.map((s) => String(s).trim()).filter((s) => VALID_SCOPES.has(s)))];
  }

  private toDto(t: ConnectorToken) {
    return {
      id: t.id,
      name: t.name,
      prefix: t.prefix,
      permissions: t.permissions || [],
      isActive: t.isActive,
      expiresAt: t.expiresAt ? t.expiresAt.toISOString() : null,
      lastUsedAt: t.lastUsedAt ? t.lastUsedAt.toISOString() : null,
      createdAt: t.createdAt.toISOString(),
    };
  }

  async listTokens(companyId: string) {
    const rows = await this.tokenRepo.find({
      where: { companyId },
      order: { createdAt: 'DESC' },
    });
    return rows.map((r) => this.toDto(r));
  }

  async createToken(
    companyId: string,
    userId: string | null,
    body: { name?: string; permissions?: string[]; expiresInDays?: number | null },
  ) {
    const name = String(body?.name || '').trim();
    if (!name) throw new BadRequestException('Token name is required.');
    const permissions = this.sanitizeScopes(body?.permissions);
    if (!permissions.length) throw new BadRequestException('Select at least one permission scope.');

    const rawToken = `df_live_${randomBytes(24).toString('hex')}`;
    const prefix = rawToken.slice(0, 14);
    const tokenHash = this.hashToken(rawToken);
    const days = body?.expiresInDays && Number(body.expiresInDays) > 0 ? Number(body.expiresInDays) : null;
    const expiresAt = days ? new Date(Date.now() + days * 86_400_000) : null;

    const entity = this.tokenRepo.create({
      companyId,
      createdByUserId: userId,
      name,
      prefix,
      tokenHash,
      permissions,
      isActive: true,
      expiresAt,
    });
    const saved = await this.tokenRepo.save(entity);
    return { ...this.toDto(saved), token: rawToken };
  }

  async updateToken(
    companyId: string,
    id: string,
    body: { name?: string; permissions?: string[]; isActive?: boolean },
  ) {
    const existing = await this.tokenRepo.findOne({ where: { id, companyId } });
    if (!existing) throw new NotFoundException('Token not found.');
    if (body.name !== undefined && body.name.trim()) existing.name = body.name.trim();
    if (body.permissions !== undefined) {
      const scopes = this.sanitizeScopes(body.permissions);
      if (!scopes.length) throw new BadRequestException('Select at least one permission scope.');
      existing.permissions = scopes;
    }
    if (body.isActive !== undefined) existing.isActive = Boolean(body.isActive);
    const saved = await this.tokenRepo.save(existing);
    return this.toDto(saved);
  }

  async revokeToken(companyId: string, id: string) {
    const existing = await this.tokenRepo.findOne({ where: { id, companyId } });
    if (!existing) throw new NotFoundException('Token not found.');
    await this.tokenRepo.remove(existing);
    return { ok: true };
  }

  async authenticateRawToken(rawToken: string): Promise<ConnectorToken> {
    const clean = String(rawToken || '').trim();
    if (!clean.startsWith('df_live_')) {
      throw new UnauthorizedException('Invalid DashFlow connector token.');
    }
    const token = await this.tokenRepo.findOne({ where: { tokenHash: this.hashToken(clean) } });
    if (!token || !token.isActive) {
      throw new UnauthorizedException('Connector token is invalid or paused.');
    }
    if (token.expiresAt && token.expiresAt.getTime() < Date.now()) {
      throw new UnauthorizedException('Connector token has expired.');
    }
    token.lastUsedAt = new Date();
    void this.tokenRepo.update({ id: token.id }, { lastUsedAt: token.lastUsedAt });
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
        description: 'List recent attendance records for the company.',
        scope: 'attendance:read',
        inputSchema: { type: 'object', properties: { limit: { type: 'number' } } },
      });
    }

    if (has('leaves:read')) {
      tools.push({
        name: 'list_leaves',
        description: 'List recent leave requests for the company.',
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
    const allowed = this.getMcpToolsForPermissions(token.permissions || []);
    const tool = allowed.find((t) => t.name === toolName);
    if (!tool) {
      throw new UnauthorizedException(`Token does not have permission for tool "${toolName}".`);
    }

    const companyId = token.companyId;
    const limit = Math.min(100, Math.max(1, Number(args?.limit) || 30));

    switch (toolName) {
      case 'list_tasks': {
        const where: any = { companyId };
        if (args.status) where.status = String(args.status).trim().toLowerCase();
        if (args.assigneeId) where.assigneeId = String(args.assigneeId);
        if (args.projectId) where.projectId = String(args.projectId);
        if (args.priority) where.priority = String(args.priority);
        const rows = await this.taskRepo.find({ where, order: { createdAt: 'DESC' }, take: limit });
        return rows.map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          priority: t.priority,
          progress: t.progress,
          assigneeId: t.assigneeId,
          projectId: t.projectId,
          deadline: t.deadline,
        }));
      }
      case 'get_task': {
        const task = await this.taskRepo.findOne({ where: { id: String(args.id), companyId } });
        if (!task) throw new NotFoundException('Task not found.');
        return task;
      }
      case 'create_task': {
        const status = String(args.status || 'todo').trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-') || 'todo';
        const entity = this.taskRepo.create({
          companyId,
          title: String(args.title || '').trim(),
          description: args.description ? String(args.description) : undefined,
          status,
          priority: args.priority || 'medium',
          assigneeId: args.assigneeId || undefined,
          projectId: args.projectId || undefined,
          deadline: args.deadline ? new Date(args.deadline) : undefined,
          progress: status === 'done' ? 100 : 0,
          createdById: token.createdByUserId || undefined,
        });
        return this.taskRepo.save(entity);
      }
      case 'update_task': {
        const task = await this.taskRepo.findOne({ where: { id: String(args.id), companyId } });
        if (!task) throw new NotFoundException('Task not found.');
        if (args.title !== undefined) task.title = String(args.title).trim();
        if (args.status !== undefined) {
          task.status = String(args.status).trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-') || task.status;
          if (task.status === 'done') task.progress = 100;
        }
        if (args.priority !== undefined) task.priority = String(args.priority);
        if (args.assigneeId !== undefined) task.assigneeId = args.assigneeId || null;
        if (args.progress !== undefined) task.progress = Math.min(100, Math.max(0, Number(args.progress) || 0));
        return this.taskRepo.save(task);
      }
      case 'list_projects': {
        return this.projectRepo.find({ where: { companyId }, order: { createdAt: 'DESC' }, take: limit });
      }
      case 'list_employees': {
        const emps = await this.employeeRepo.find({
          where: { companyId },
          relations: ['user', 'designation'],
          take: limit,
        });
        return emps.map((e) => ({
          id: e.id,
          name: `${e.user?.firstName || ''} ${e.user?.lastName || ''}`.trim() || 'Unnamed',
          email: e.user?.email || null,
          designation: e.designation?.name || null,
          status: e.status,
        }));
      }
      case 'list_attendance': {
        const records = await this.attendanceRepo.find({
          where: { employee: { companyId } },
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
        const where: any = { companyId };
        if (args.status) where.status = String(args.status);
        return this.leaveRepo.find({ where, order: { createdAt: 'DESC' }, take: limit });
      }
      case 'list_expenses': {
        return this.expenseRepo.find({ where: { companyId }, order: { createdAt: 'DESC' }, take: limit });
      }
      default:
        throw new BadRequestException(`Unknown tool "${toolName}".`);
    }
  }
}
