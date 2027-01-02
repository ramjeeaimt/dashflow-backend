import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In } from 'typeorm';
import { Client } from '../clients/client.entity';
import { Project } from './entities/project.entity';
import { Task } from './entities/task.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { Employee } from '../employees/employee.entity';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const INACTIVE_PROJECT_STATUSES = new Set([
  'completed',
  'cancelled',
  'canceled',
  'archived',
  'inactive',
  'closed',
]);

/** Returns true when a project is active (not completed/archived/cancelled/inactive). */
export function isActiveProject(project: { status?: string | null; phase?: string | null }): boolean {
  const status = String(project?.status || 'active').trim().toLowerCase();
  const phase = String(project?.phase || '').trim().toLowerCase();
  return !INACTIVE_PROJECT_STATUSES.has(status) && !INACTIVE_PROJECT_STATUSES.has(phase);
}

/** Whole days from today until `deadline`; negative once the date has passed. */
function daysUntil(deadline: Date | string | null | undefined): number | null {
  if (!deadline) return null;
  const target = new Date(deadline);
  if (Number.isNaN(target.getTime())) return null;
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  target.setHours(0, 0, 0, 0);
  return Math.round(
    (target.getTime() - startOfToday.getTime()) / (1000 * 60 * 60 * 24),
  );
}


const HEALTH_RANK = { overdue: 0, 'at-risk': 1, 'on-track': 2, completed: 3 };

function compareByAttention(a: any, b: any): number {
  const rank = HEALTH_RANK[a.health] - HEALTH_RANK[b.health];
  if (rank !== 0) return rank;

  // Within a bucket, the soonest deadline wins; undated projects trail.
  if (a.daysRemaining === null && b.daysRemaining === null) return 0;
  if (a.daysRemaining === null) return 1;
  if (b.daysRemaining === null) return -1;
  return a.daysRemaining - b.daysRemaining;
}

@Injectable()
export class ProjectsService {
  constructor(
    @InjectRepository(Client)
    private readonly clientRepository: Repository<Client>,
    @InjectRepository(Project)
    private readonly projectRepository: Repository<Project>,
    @InjectRepository(Task)
    private readonly taskRepository: Repository<Task>,
    @InjectRepository(Employee)
    private readonly employeeRepository: Repository<Employee>,
    private readonly notificationsService: NotificationsService,
  ) { }

  // Clients
  async createClient(data: Partial<Client>): Promise<Client> {
    return this.clientRepository.save(this.clientRepository.create(data));
  }

  async findAllClients(companyId: string): Promise<Client[]> {
    return this.clientRepository.find({ where: { companyId } });
  }

  /** One client of this company with its invoices (project details modal). */
  async findClientWithInvoices(id: string, companyId: string): Promise<Client> {
    const client = UUID_PATTERN.test(String(id || '')) && companyId
      ? await this.clientRepository.findOne({ where: { id, companyId }, relations: ['invoices'] })
      : null;
    if (!client) throw new NotFoundException('Client not found');
    return client;
  }

  /** Keeps only ids of current employees of this company (drops junk and other companies' ids). */
  private async ownEmployeeIds(ids: any, companyId?: string | null): Promise<string[]> {
    const wanted = [...new Set(this.normalizeAssigned(ids).filter((id) => UUID_PATTERN.test(id)))];
    if (!wanted.length || !companyId) return [];
    const rows = await this.employeeRepository.find({
      where: { id: In(wanted), companyId, isDeleted: false }, select: ['id'],
    });
    const found = new Set(rows.map((r) => r.id));
    return wanted.filter((id) => found.has(id));
  }

  private async checkClient(clientId?: string, companyId?: string) {
    if (!clientId) return;
    if (!companyId || !(await this.clientRepository.findOne({
      where: { id: clientId, companyId }, select: ['id'],
    }))) throw new NotFoundException('Client not found');
  }

  // Projects
  async createProject(data: Partial<Project>): Promise<Project> {
    await this.checkClient(data.clientId, data.companyId);
    // Sanitize dates: convert empty strings to null/undefined
    if ((data as any).assigningDate === '' || (typeof data.assigningDate === 'string' && (data.assigningDate as string).trim() === '')) {
      data.assigningDate = undefined;
    }
    if ((data as any).deadline === '' || (typeof data.deadline === 'string' && (data.deadline as string).trim() === '')) {
      data.deadline = undefined;
    }
    if ((data as any)['assignedEmployeeIds'] && Array.isArray((data as any)['assignedEmployeeIds'])) {
      data.assignedPeople = (data as any)['assignedEmployeeIds'];
    }

    if (data.assignedPeople !== undefined && data.assignedPeople !== null) {
      data.assignedPeople = (await this.ownEmployeeIds(data.assignedPeople, data.companyId)).join(',') as any;
    }

    const project = await this.projectRepository.save(this.projectRepository.create(data));

    // Notify Admins about the project creation (run in background)
    this.resolveEmployeeNames(project.assignedPeople, project.companyId).then(assignedNames => {
      this.notificationsService.send({
        title: 'New Project Created',
        message: `A new project has been created: ${project.projectName}.`,
        type: 'both',
        recipientFilter: 'admin',
        companyId: project.companyId,
        metadata: {
          type: 'PROJECT_CREATED',
          projectId: project.id,
          projectName: project.projectName,
          deadline: project.deadline,
          project: { ...project, assignedPeople: assignedNames }
        }
      }).catch(err => {
        console.error('[ProjectsService] Failed to notify admins of project creation:', err.message);
      });
    });

    // Send notifications to assigned employees
    if (project.assignedPeople && project.assignedPeople.length > 0) {
      try {
        const employees = await this.employeeRepository.find({
          where: { id: In(this.normalizeAssigned(project.assignedPeople)), companyId: project.companyId, isDeleted: false },
          relations: ['user']
        });

        const recipients = employees.filter(e => e.user?.isActive !== false &&
          !['inactive', 'terminated', 'resigned', 'left'].includes(String(e.status).trim().toLowerCase()));
        const recipientIds = recipients.map(emp => emp.userId).filter(Boolean);
        const recipientEmails = recipients.map(emp => emp.user?.email).filter(Boolean);

        if (recipientIds.length > 0) {
          await this.notificationsService.send({
            title: 'New Project Assignment',
            message: `You have been assigned to a new project: ${project.projectName}.`,
            type: 'both',
            recipientFilter: 'custom',
            recipientIds,
            recipientEmails,
            companyId: project.companyId,
            metadata: {
              type: 'PROJECT_ASSIGNED',
              projectId: project.id,
              projectName: project.projectName,
              deadline: project.deadline
            }
          });
        }
      } catch (err) {
        console.error('[ProjectsService] Failed to notify assigned employees:', err.message);
      }
    }

    return project;
  }

  async findAllProjects(
    companyId: string,
    includeInactive = false,
    filters: {
      view?: string;
      search?: string;
      phase?: string;
      deadlineStatus?: string;
      budget?: string;
      projectType?: string;
      sort?: string;
    } = {},
  ): Promise<any[]> {
    const qb = this.projectsWithClient().where('project.companyId = :companyId', { companyId });

    if (filters.search && filters.search.trim()) {
      const term = `%${filters.search.trim().toLowerCase()}%`;
      qb.andWhere(
        "(LOWER(COALESCE(project.projectName, '')) LIKE :term OR LOWER(COALESCE(project.clientName, '')) LIKE :term OR LOWER(COALESCE(client.name, '')) LIKE :term OR LOWER(COALESCE(project.clientEmail, '')) LIKE :term)",
        { term },
      );
    }
    if (filters.phase && filters.phase.trim()) {
      qb.andWhere('LOWER(COALESCE(project.phase, \'\')) = :phase', {
        phase: filters.phase.trim().toLowerCase(),
      });
    }
    if (filters.projectType === 'company') {
      qb.andWhere('project.isCompanyProject = true');
    } else if (filters.projectType === 'client') {
      qb.andWhere('(project.isCompanyProject = false OR project.isCompanyProject IS NULL)');
    }

    const projects = await qb.getMany();
    const visible = includeInactive ? projects : projects.filter(isActiveProject);

    const directory = await this.buildEmployeeDirectory(
      companyId, visible.flatMap((p) => this.normalizeAssigned(p.assignedPeople)),
    );

    let decorated = visible.map((project) => this.decorateProject(project, directory));

    // Apply view tab filter
    if (filters.view === 'active') {
      decorated = decorated.filter((p) => p.health !== 'completed');
    } else if (filters.view === 'attention') {
      decorated = decorated.filter((p) => p.health === 'overdue' || p.health === 'at-risk');
    } else if (filters.view === 'completed') {
      decorated = decorated.filter((p) => p.health === 'completed');
    }

    // Apply deadlineStatus filter
    if (filters.deadlineStatus) {
      const ds = filters.deadlineStatus.trim().toLowerCase();
      if (ds === 'overdue') {
        decorated = decorated.filter((p) => p.isOverdue);
      } else if (ds === 'week' || ds === 'due soon' || ds === 'due-soon') {
        decorated = decorated.filter(
          (p) => p.daysRemaining !== null && p.daysRemaining >= 0 && p.daysRemaining <= 7,
        );
      } else if (ds === 'month') {
        decorated = decorated.filter(
          (p) => p.daysRemaining !== null && p.daysRemaining >= 0 && p.daysRemaining <= 30,
        );
      } else if (ds === 'none' || ds === 'no deadline') {
        decorated = decorated.filter((p) => p.daysRemaining === null);
      }
    }

    // Apply budget filter
    if (filters.budget) {
      const b = filters.budget.trim().toLowerCase();
      if (b === 'low') decorated = decorated.filter((p) => p.totalPayment < 50000);
      else if (b === 'medium') decorated = decorated.filter((p) => p.totalPayment >= 50000 && p.totalPayment <= 200000);
      else if (b === 'high') decorated = decorated.filter((p) => p.totalPayment > 200000);
    }

    // Apply sorting
    const sortKey = String(filters.sort || 'Priority').trim().toLowerCase();
    if (sortKey.includes('name')) {
      decorated.sort((a, b) => String(a.projectName || '').localeCompare(String(b.projectName || '')));
    } else if (sortKey.includes('deadline')) {
      decorated.sort((a, b) => (a.daysRemaining ?? 99999) - (b.daysRemaining ?? 99999));
    } else if (sortKey.includes('value') || sortKey.includes('budget') || sortKey.includes('payment')) {
      decorated.sort((a, b) => (b.totalPayment || 0) - (a.totalPayment || 0));
    } else if (sortKey.includes('outstanding')) {
      decorated.sort((a, b) => (b.outstandingPayment || 0) - (a.outstandingPayment || 0));
    } else {
      decorated.sort(compareByAttention);
    }

    return decorated;
  }

  private projectsWithClient() {
    return this.projectRepository.createQueryBuilder('project')
      .leftJoinAndSelect('project.client', 'client');
  }

  async findOneProject(id: string): Promise<Project | null> {
    return this.projectsWithClient().where('project.id = :id', { id }).getOne();
  }


  async findOneProjectDetailed(id: string): Promise<any | null> {
    const project = await this.findOneProject(id);
    if (!project) return null;

    const directory = await this.buildEmployeeDirectory(
      project.companyId, this.normalizeAssigned(project.assignedPeople),
    );
    return this.decorateProject(project, directory);
  }


  private normalizeAssigned(assignedPeople: any): string[] {
    if (!assignedPeople) return [];
    const raw = Array.isArray(assignedPeople)
      ? assignedPeople
      : String(assignedPeople).replace(/[{}"]/g, '').split(',');
    return raw.map((v) => String(v).trim()).filter(Boolean);
  }

  private async buildEmployeeDirectory(companyId: string, ids: string[]): Promise<Map<string, any>> {
    const directory = new Map<string, any>();

    const uuids = [...new Set(ids.filter((id) => UUID_PATTERN.test(id)))];
    if (uuids.length === 0) return directory;

    const employees = await this.employeeRepository.find({
      where: { id: In(uuids), companyId, isDeleted: false },
      relations: ['user', 'designation'],
    });

    for (const employee of employees) {
      if (employee.user?.isActive === false ||
          ['inactive', 'terminated', 'resigned', 'left'].includes(String(employee.status).trim().toLowerCase())) continue;
      const name = employee.user
        ? `${employee.user.firstName || ''} ${employee.user.lastName || ''}`.trim()
        : '';
      directory.set(employee.id, {
        id: employee.id,
        name: name || 'Unnamed employee',
        email: employee.user?.email || null,
        avatar: employee.avatar || null,
        designation: employee.designation?.name || null,
        employeeCode: employee.employeeCode || null,
      });
    }
    return directory;
  }

  private decorateProject(project: Project, directory: Map<string, any>): any {
    const assignedPeople = this.normalizeAssigned(project.assignedPeople);
    const assignedEmployees = assignedPeople.map(id => directory.get(id)).filter(Boolean);

    const totalPayment = Number(project.totalPayment) || 0;
    const paymentReceived = Number(project.paymentReceived) || 0;
    const outstandingPayment = Math.max(totalPayment - paymentReceived, 0);
    const paymentProgress =
      totalPayment > 0
        ? Math.min(Math.round((paymentReceived / totalPayment) * 100), 100)
        : 0;

    const isCompleted =
      project.phase === 'Completed' || project.status === 'completed';
    const daysRemaining = daysUntil(project.deadline);
    const isOverdue = !isCompleted && daysRemaining !== null && daysRemaining < 0;

    let health: 'completed' | 'overdue' | 'at-risk' | 'on-track' = 'on-track';
    if (isCompleted) health = 'completed';
    else if (isOverdue) health = 'overdue';
    else if (daysRemaining !== null && daysRemaining <= 7) health = 'at-risk';

    return {
      ...project,
      assignedPeople,
      assignedEmployees,
      teamSize: assignedEmployees.length,
      totalPayment,
      paymentReceived,
      outstandingPayment,
      paymentProgress,
      daysRemaining,
      isOverdue,
      health,
      derivedStatus: isCompleted ? 'completed' : project.status || 'active',
    };
  }

  async updateProject(id: string, data: Partial<Project>): Promise<Project | null> {
    try {
      const updateData: any = {};
      const columnNames = this.projectRepository.metadata.columns.map(c => c.propertyName);

      for (const key of Object.keys(data)) {
        if (columnNames.includes(key) && key !== 'id' && key !== 'createdAt' && key !== 'updatedAt') {
          updateData[key] = (data as any)[key];
        }
      }

      // Sanitize dates
      if (updateData.assigningDate === '' || (typeof updateData.assigningDate === 'string' && updateData.assigningDate.trim() === '')) {
        updateData.assigningDate = null;
      }
      if (updateData.deadline === '' || (typeof updateData.deadline === 'string' && updateData.deadline.trim() === '')) {
        updateData.deadline = null;
      }

      // Map frontend assignedEmployeeIds to assignedPeople if provided
      if (data['assignedEmployeeIds'] && Array.isArray(data['assignedEmployeeIds'])) {
        updateData.assignedPeople = data['assignedEmployeeIds'];
      }

      // Fetch old project to compare changes
      const oldProject = await this.findOneProject(id);
      if (updateData.assignedPeople !== undefined && updateData.assignedPeople !== null) {
        updateData.assignedPeople = await this.ownEmployeeIds(updateData.assignedPeople, oldProject?.companyId);
      }
      await this.checkClient(updateData.clientId, oldProject?.companyId);
      const updatedFields: { field: string; oldValue: any; newValue: any }[] = [];

      if (oldProject) {
        for (const key of Object.keys(updateData)) {
          let oldVal = (oldProject as any)[key];
          let newVal = updateData[key];

          // Handle simple-array comparison (assignedPeople)
          if (key === 'assignedPeople') {
            const oldArr = Array.isArray(oldVal) ? oldVal.join(',') : (oldVal || '');
            const newArr = Array.isArray(newVal) ? newVal.join(',') : (newVal || '');
            if (oldArr !== newArr) {
              updatedFields.push({ field: key, oldValue: oldArr, newValue: newArr });
            }
          } else {
            const normalizedOld = (oldVal === null || oldVal === undefined) ? '' : String(oldVal);
            const normalizedNew = (newVal === null || newVal === undefined) ? '' : String(newVal);
            if (normalizedOld !== normalizedNew) {
              updatedFields.push({ field: key, oldValue: oldVal, newValue: newVal });
            }
          }
        }
      }

      // TypeORM update() does not apply transformers, so simple-arrays must be joined manually
      if (Array.isArray(updateData.assignedPeople)) {
        updateData.assignedPeople = updateData.assignedPeople.join(',');
      }

      if (Object.keys(updateData).length > 0) {
        await this.projectRepository.update(id, updateData);
      }

      const updatedProject = await this.findOneProject(id);

      if (updatedProject && updatedFields.length > 0) {
        // Notify newly assigned employees on project update
        const oldSet = new Set(this.normalizeAssigned(oldProject?.assignedPeople));
        const newIds = this.normalizeAssigned(updatedProject.assignedPeople).filter(
          (empId) => !oldSet.has(empId),
        );
        if (newIds.length > 0) {
          this.employeeRepository
            .find({
              where: { id: In(newIds), companyId: updatedProject.companyId, isDeleted: false },
              relations: ['user'],
            })
            .then((employees) => {
              const recipients = employees.filter(
                (e) =>
                  e.user?.isActive !== false &&
                  !['inactive', 'terminated', 'resigned', 'left'].includes(
                    String(e.status).trim().toLowerCase(),
                  ),
              );
              const recipientIds = recipients.map((emp) => emp.userId).filter(Boolean);
              const recipientEmails = recipients.map((emp) => emp.user?.email).filter(Boolean);
              if (recipientIds.length > 0) {
                return this.notificationsService.send({
                  title: 'New Project Assignment',
                  message: `You have been assigned to project: ${updatedProject.projectName}.`,
                  type: 'both',
                  recipientFilter: 'custom',
                  recipientIds,
                  recipientEmails,
                  companyId: updatedProject.companyId,
                  metadata: {
                    type: 'PROJECT_ASSIGNED',
                    projectId: updatedProject.id,
                    projectName: updatedProject.projectName,
                    deadline: updatedProject.deadline,
                  },
                });
              }
            })
            .catch((err) => {
              console.error('[ProjectsService] Failed to notify newly assigned employees:', err.message);
            });
        }

        // 1. Notify Admins about the project update with changed fields (run in background)
        Promise.all([
          this.resolveEmployeeNames(oldProject?.assignedPeople, updatedProject.companyId),
          this.resolveEmployeeNames(updatedProject.assignedPeople, updatedProject.companyId)
        ]).then(([oldAssignedNames, newAssignedNames]) => {

          const assignedField = updatedFields.find(f => f.field === 'assignedPeople');
          if (assignedField) {
            assignedField.oldValue = oldAssignedNames || 'none';
            assignedField.newValue = newAssignedNames || 'none';
          }

          this.notificationsService.send({
            title: 'Project Updated',
            message: `The project "${updatedProject.projectName}" has been updated.`,
            type: 'both',
            recipientFilter: 'admin',
            companyId: updatedProject.companyId,
            metadata: {
              type: 'PROJECT_UPDATED',
              projectId: updatedProject.id,
              projectName: updatedProject.projectName,
              updatedFields: updatedFields,
              project: { ...updatedProject, assignedPeople: newAssignedNames }
            }
          }).catch(err => {
            console.error('[ProjectsService] Failed to notify admins of project update:', err.message);
          });
        });
      }

      return updatedProject;
    } catch (error) {
      console.error('[ProjectsService.updateProject] Error updating project:', error);
      throw error;
    }
  }

  async addAttachment(
    id: string,
    attachment: {
      id: string;
      name: string;
      url: string;
      publicId?: string;
      mimeType?: string;
      size?: number;
      uploadedAt?: string;
    },
  ): Promise<Project> {
    const project = await this.findOneProject(id);
    if (!project) throw new NotFoundException('Project not found');
    const current = Array.isArray(project.attachments) ? project.attachments : [];
    project.attachments = [...current, attachment];
    return this.projectRepository.save(project);
  }

  async removeAttachment(id: string, attachmentId: string): Promise<Project> {
    const project = await this.findOneProject(id);
    if (!project) throw new NotFoundException('Project not found');
    const current = Array.isArray(project.attachments) ? project.attachments : [];
    project.attachments = current.filter((a) => a.id !== attachmentId);
    return this.projectRepository.save(project);
  }

  async deleteProject(id: string): Promise<void> {
    // All or nothing: a failure halfway leaves the project and its tasks as they were.
    await this.projectRepository.manager.transaction(async (manager) => {
      const tasks = await manager.find(Task, { where: { projectId: id }, select: ['id'] });

      if (tasks.length > 0) {
        const taskIds = tasks.map(t => t.id);

        // Nullify taskId in time_entry to prevent constraint violations
        await manager.query(`UPDATE "time_entry" SET "taskId" = NULL WHERE "taskId" = ANY($1)`, [taskIds]);

        // Delete sidecar data for these tasks
        await manager.query(`DELETE FROM "task_comments" WHERE "taskId" = ANY($1)`, [taskIds]);
        await manager.query(`DELETE FROM "task_activities" WHERE "taskId" = ANY($1)`, [taskIds]);
        await manager.query(`DELETE FROM "task_time_logs" WHERE "taskId" = ANY($1)`, [taskIds]);

        await manager.delete(Task, { id: In(taskIds) });
      }

      // The project's chat goes with it.
      await manager.query(`DELETE FROM "project_message" WHERE "projectId" = $1`, [id]);

      await manager.delete(Project, id);
    });
  }

  // Tasks
  async findAllTasksByCompany(companyId: string): Promise<Task[]> {
    return this.taskRepository.find({
      where: [
        { companyId },
        { project: { companyId } }
      ],
      relations: ['assignee', 'assignee.user', 'project'],
      order: { createdAt: 'DESC' }
    });
  }

  async resolveEmployeeNames(assignedPeople: any, companyId?: string | null): Promise<string> {
    try {
      if (!assignedPeople) return '';

      const ids = this.normalizeAssigned(assignedPeople).filter((id) => UUID_PATTERN.test(id));
      if (ids.length === 0 || !companyId) return '';

      const employees = await this.employeeRepository.find({
        where: { id: In(ids), companyId },
        select: ['id', 'user'],
        relations: ['user']
      });

      return employees.map(emp => emp.user ? `${emp.user.firstName} ${emp.user.lastName}` : 'Unknown Employee').join(', ');
    } catch (err) {
      console.error('[ProjectsService] Error resolving employee names:', err.message);
      return Array.isArray(assignedPeople) ? assignedPeople.join(', ') : String(assignedPeople);
    }
  }
}
