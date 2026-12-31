import { isActiveProject } from '../projects/projects.service';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import type { Express } from 'express';
import { Project } from '../projects/entities/project.entity';
import { Employee } from '../employees/employee.entity';
import { User } from '../users/user.entity';
import { hasLeft, TaskActor, TasksService } from '../projects/tasks.service';
import { CloudinaryService } from '../cloudinary/cloudinary.service';
import { NotificationsGateway } from '../notifications/notifications.gateway';
import { NotificationsService } from '../notifications/notifications.service';
import { ChatAttachment, ProjectMessage } from './project-message.entity';
import { checkChatFile, ourChatFile, startChatUpload } from './chat-files';

const MAX_TEXT = 4000;
const MAX_ATTACHMENTS = 10;
/** How long the "managers who wrote here" list is kept before it is looked up again. */
const MANAGERS_CACHE_MS = 10 * 60_000;

/**
 * Team chat per project. A project's team is its `assignedPeople` (employee
 * ids). Team members and managers of the same company can read and write.
 */
@Injectable()
export class ProjectChatService {
  constructor(
    @InjectRepository(ProjectMessage)
    private readonly messages: Repository<ProjectMessage>,
    @InjectRepository(Project)
    private readonly projects: Repository<Project>,
    @InjectRepository(Employee)
    private readonly employees: Repository<Employee>,
    @InjectRepository(User)
    private readonly users: Repository<User>,
    private readonly tasks: TasksService,
    private readonly cloudinary: CloudinaryService,
    private readonly gateway: NotificationsGateway,
    private readonly notifications: NotificationsService,
  ) {}

  actor(user: any): Promise<TaskActor> {
    return this.tasks.resolveActor(user);
  }

  private team(project: Project): string[] {
    const raw: any = project.assignedPeople;
    const list = Array.isArray(raw) ? raw : String(raw || '').replace(/[{}"]/g, '').split(',');
    return list.map((v) => String(v).trim()).filter(Boolean);
  }

  private isMember(project: Project, actor: TaskActor): boolean {
    if (project.companyId !== actor.companyId) return false;
    if (actor.privileged) return true;
    return !!actor.employeeId && this.team(project).includes(actor.employeeId);
  }

  private async loadProject(projectId: string, actor: TaskActor): Promise<Project> {
    const project = await this.projects.findOne({ where: { id: projectId } });
    if (!project || project.companyId !== actor.companyId) {
      throw new NotFoundException('Project not found');
    }
    if (!this.isMember(project, actor)) {
      throw new ForbiddenException('Only this project\'s team can open its chat.');
    }
    return project;
  }

  /** Team members with name, role and user id. */
  private async teamPeople(project: Project): Promise<any[]> {
    return (await this.teamPeopleMany([project])).get(project.id) || [];
  }

  /** Team members of several projects with one employee query. */
  private async teamPeopleMany(projects: Project[]): Promise<Map<string, any[]>> {
    const out = new Map<string, any[]>();
    const ids = [...new Set(projects.flatMap((p) => this.team(p)).filter((id) => /^[0-9a-f-]{36}$/i.test(id)))];
    const companyId = projects[0]?.companyId;
    const rows = ids.length && companyId
      ? await this.employees.find({
        where: { id: In(ids), companyId },
        relations: ['user', 'designation'],
      })
      : [];
    const people = new Map(
      rows.filter((e) => !hasLeft(e) && e.user?.isActive !== false).map((e) => [e.id, {
        id: e.id,
        userId: e.userId,
        name: e.user ? `${e.user.firstName || ''} ${e.user.lastName || ''}`.trim() || 'Employee' : 'Employee',
        email: e.user?.email || null,
        avatar: (e as any).avatar || null,
        designation: (e as any).designation?.name || null,
      }]),
    );
    for (const p of projects) {
      out.set(p.id, this.team(p).map((id) => people.get(id)).filter(Boolean));
    }
    return out;
  }

  /** Projects this person is on (managers: every company project), newest chat first. */
  async myProjects(actor: TaskActor): Promise<any[]> {
    const all = await this.projects.find({ where: { companyId: actor.companyId } });
    const mine = all.filter((p) => isActiveProject(p) && this.isMember(p, actor));
    if (!mine.length) return [];
    // Latest message of every project in one query, and every team in one more.
    const lastRows: ProjectMessage[] = await this.messages
      .createQueryBuilder('m')
      .distinctOn(['m.projectId'])
      .where('m.projectId IN (:...ids)', { ids: mine.map((p) => p.id) })
      .orderBy('m.projectId')
      .addOrderBy('m.createdAt', 'DESC')
      .addOrderBy('m.id', 'DESC')
      .getMany();
    const lastBy = new Map(lastRows.map((m) => [m.projectId, m]));
    const teams = await this.teamPeopleMany(mine);
    const out: any[] = mine.map((p) => {
      const last = lastBy.get(p.id);
      const team = teams.get(p.id) || [];
      return {
        id: p.id,
        projectName: p.projectName,
        description: p.description,
        phase: p.phase,
        status: p.status,
        deadline: p.deadline,
        assigningDate: p.assigningDate,
        clientName: p.clientName,
        team,
        teamSize: team.length,
        lastMessage: last ? this.view(last) : null,
      };
    });
    return out.sort((a, b) => {
      const ta = a.lastMessage ? new Date(a.lastMessage.createdAt).getTime() : 0;
      const tb = b.lastMessage ? new Date(b.lastMessage.createdAt).getTime() : 0;
      return tb - ta || String(a.projectName).localeCompare(String(b.projectName));
    });
  }

  async projectInfo(projectId: string, actor: TaskActor) {
    const project = await this.loadProject(projectId, actor);
    return {
      id: project.id,
      projectName: project.projectName,
      description: project.description,
      phase: project.phase,
      status: project.status,
      deadline: project.deadline,
      assigningDate: project.assigningDate,
      clientName: project.clientName,
      team: await this.teamPeople(project),
    };
  }

  /**
   * Newest first, `limit` at a time. For older pages pass `beforeId` (the
   * oldest message shown); `before` (ISO time) still works for older apps.
   * Paging on (time, id) means messages with the same time are never skipped.
   */
  async list(projectId: string, actor: TaskActor, before?: string, limit = 40, beforeId?: string) {
    await this.loadProject(projectId, actor);
    const take = Math.min(Math.max(Number(limit) || 40, 1), 100);
    const qb = this.messages
      .createQueryBuilder('m')
      .where('m.projectId = :projectId', { projectId })
      .orderBy('m.createdAt', 'DESC')
      .addOrderBy('m.id', 'DESC')
      .take(take);
    const anchor = beforeId && /^[0-9a-f-]{36}$/i.test(beforeId)
      ? await this.messages.findOne({ where: { id: beforeId, projectId } })
      : null;
    if (anchor) {
      qb.andWhere('(m.createdAt < :at OR (m.createdAt = :at AND m.id < :aid))', {
        at: anchor.createdAt, aid: anchor.id,
      });
    } else if (before) {
      const d = new Date(before);
      if (!Number.isNaN(d.getTime())) qb.andWhere('m.createdAt < :at', { at: d });
    }
    const rows = await qb.getMany();
    return rows.map((m) => this.view(m));
  }

  async send(
    projectId: string,
    actor: TaskActor,
    body: { text?: string; attachments?: ChatAttachment[] },
  ) {
    const project = await this.loadProject(projectId, actor);
    const text = String(body?.text ?? '').trim().slice(0, MAX_TEXT);
    const attachments = this.cleanAttachments(body?.attachments);
    if (!text && !attachments.length) {
      throw new BadRequestException('Write a message or attach a file.');
    }
    const saved = await this.messages.save(
      this.messages.create({
        projectId,
        companyId: actor.companyId,
        senderUserId: actor.userId,
        senderEmployeeId: actor.employeeId,
        senderName: actor.name,
        text: text || null,
        attachments: attachments.length ? attachments : null,
        deletedAt: null,
      }),
    );
    const view = this.view(saved);
    this.fanOut(project, actor, view).catch(() => undefined);
    return view;
  }

  async remove(messageId: string, actor: TaskActor) {
    const msg = await this.messages.findOne({ where: { id: messageId } });
    if (!msg || msg.companyId !== actor.companyId) throw new NotFoundException('Message not found');
    // Off the team means out of the chat, for reading and for deleting.
    const project = await this.loadProject(msg.projectId, actor);
    if (msg.senderUserId !== actor.userId && !actor.privileged) {
      throw new ForbiddenException('You can only delete your own messages.');
    }
    msg.deletedAt = new Date();
    msg.text = null;
    msg.attachments = null;
    await this.messages.save(msg);
    const view = this.view(msg);
    this.fanOut(project, actor, view, true).catch(() => undefined);
    return view;
  }

  /**
   * Uploads one file to Cloudinary and returns it ready to attach. Only for
   * people on a project: the given `projectId`'s team, or (older apps that
   * send no project) anyone on at least one active project, or a manager.
   */
  async upload(file: Express.Multer.File, actor: TaskActor, projectId?: string) {
    if (projectId && /^[0-9a-f-]{36}$/i.test(projectId)) {
      await this.loadProject(projectId, actor);
    } else if (!actor.privileged) {
      const ids = await this.tasks.projectIdsForEmployee(actor.employeeId, actor.companyId);
      if (!ids.length) throw new ForbiddenException('Only a project\'s team can share files in its chat.');
    }
    const mime = checkChatFile(file);
    const kind = mime.startsWith('image/')
      ? 'image'
      : mime.startsWith('video/')
        ? 'video'
        : mime.startsWith('audio/')
          ? 'audio'
          : 'file';
    const done = startChatUpload(actor.userId);
    try {
      const result: any = await this.cloudinary.uploadAnyFile(file).catch((e) => {
        throw new BadRequestException(`Upload failed: ${e?.message || 'unknown error'}`);
      });
      return {
        url: result.secure_url,
        publicId: result.public_id,
        kind,
        name: file.originalname || 'file',
        mime,
        size: file.size ?? null,
      } as ChatAttachment;
    } finally {
      done();
    }
  }

  /** Only files stored on our Cloudinary account; kind and type come from the stored link. */
  private cleanAttachments(raw: any): ChatAttachment[] {
    if (!Array.isArray(raw)) return [];
    const out: ChatAttachment[] = [];
    for (const a of raw) {
      if (out.length >= MAX_ATTACHMENTS) break;
      const file = ourChatFile(a?.url);
      if (!file) continue;
      out.push({
        url: file.url,
        kind: file.kind,
        name: String(a.name || 'file').slice(0, 200),
        mime: file.mime,
        size: Number.isFinite(Number(a.size)) ? Number(a.size) : null,
        publicId: a.publicId ? String(a.publicId).slice(0, 300) : null,
      });
    }
    return out;
  }

  private view(m: ProjectMessage) {
    return {
      id: m.id,
      projectId: m.projectId,
      senderUserId: m.senderUserId,
      senderEmployeeId: m.senderEmployeeId,
      senderName: m.senderName,
      text: m.deletedAt ? null : m.text,
      attachments: m.deletedAt ? [] : m.attachments || [],
      deleted: !!m.deletedAt,
      createdAt: m.createdAt,
    };
  }

  /** projectId -> managers found, every sender checked, and when. */
  private readonly managersCache = new Map<string, { ids: string[]; senders: Set<string>; at: number }>();

  /**
   * Managers who are not on the team but have written here, so they see the
   * replies. Kept for 10 minutes per project; a new sender refreshes it.
   */
  private async managersInChat(project: Project, known: Set<string>, sender?: string): Promise<string[]> {
    const cached = this.managersCache.get(project.id);
    if (cached && Date.now() - cached.at < MANAGERS_CACHE_MS && (!sender || cached.senders.has(sender))) {
      return cached.ids.filter((id) => !known.has(id));
    }
    const rows = await this.messages
      .createQueryBuilder('m')
      .select('DISTINCT m.senderUserId', 'userId')
      .where('m.projectId = :id', { id: project.id })
      .getRawMany();
    const senders = new Set<string>(rows.map((r) => r.userId).filter(Boolean));
    const ids = [...senders];
    const users = ids.length
      ? await this.users.find({
        where: { id: In(ids), isActive: true },
        relations: ['company', 'companies', 'roles', 'roles.permissions', 'permissions'],
      })
      : [];
    const managers: string[] = [];
    for (const user of users) {
      const company = [user.company, ...(user.companies || [])].find((c) => c?.id === project.companyId);
      if (!company) continue;
      user.company = company;
      const actor = await this.actor(user).catch(() => null);
      // Team members are added from the team list; here only those with company-wide access.
      if (actor?.privileged && actor.companyId === project.companyId) managers.push(user.id);
    }
    if (this.managersCache.size > 2000) this.managersCache.clear();
    this.managersCache.set(project.id, { ids: managers, senders, at: Date.now() });
    return managers.filter((id) => !known.has(id));
  }

  /** Live update to everyone on the team, and a push to the others. */
  private async fanOut(project: Project, actor: TaskActor, message: any, deleted = false) {
    const team = await this.teamPeople(project);
    const userIds = new Set<string>(team.map((t) => t.userId).filter(Boolean));
    userIds.add(actor.userId);
    for (const userId of await this.managersInChat(project, userIds, actor.userId)) userIds.add(userId);
    for (const userId of userIds) {
      this.gateway.sendToUser(userId, 'chat_message', { ...message, projectName: project.projectName });
    }
    if (deleted) return;
    const others = [...userIds].filter((id) => id !== actor.userId);
    if (!others.length) return;
    const preview = message.text
      ? String(message.text).slice(0, 120)
      : message.attachments?.length
        ? `Sent ${message.attachments.length === 1 ? 'a ' + message.attachments[0].kind : message.attachments.length + ' files'}`
        : 'New message';
    await this.notifications.sendChatPush(others, `${actor.name} · ${project.projectName}`, preview, {
      kind: 'chat',
      projectId: project.id,
      messageId: message.id,
    });
  }
}
