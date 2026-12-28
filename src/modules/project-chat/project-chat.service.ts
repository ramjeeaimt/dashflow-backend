import { isActiveProject } from '../projects/projects.service';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThan, Repository } from 'typeorm';
import type { Express } from 'express';
import { Project } from '../projects/entities/project.entity';
import { Employee } from '../employees/employee.entity';
import { User } from '../users/user.entity';
import { hasLeft, TaskActor, TasksService } from '../projects/tasks.service';
import { CloudinaryService } from '../cloudinary/cloudinary.service';
import { NotificationsGateway } from '../notifications/notifications.gateway';
import { NotificationsService } from '../notifications/notifications.service';
import { ChatAttachment, ProjectMessage } from './project-message.entity';

const MAX_TEXT = 4000;
const MAX_ATTACHMENTS = 10;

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
    const ids = this.team(project).filter((id) => /^[0-9a-f-]{36}$/i.test(id));
    if (!ids.length) return [];
    const rows = await this.employees.find({
      where: { id: In(ids), companyId: project.companyId },
      relations: ['user', 'designation'],
    });
    return rows.filter((e) => !hasLeft(e) && e.user?.isActive !== false).map((e) => ({
      id: e.id,
      userId: e.userId,
      name: e.user ? `${e.user.firstName || ''} ${e.user.lastName || ''}`.trim() || 'Employee' : 'Employee',
      email: e.user?.email || null,
      avatar: (e as any).avatar || null,
      designation: (e as any).designation?.name || null,
    }));
  }

  /** Projects this person is on (managers: every company project), newest chat first. */
  async myProjects(actor: TaskActor): Promise<any[]> {
    const all = await this.projects.find({ where: { companyId: actor.companyId } });
    const mine = all.filter((p) => isActiveProject(p) && this.isMember(p, actor));
    const out: any[] = [];
    for (const p of mine) {
      const [last, team] = await Promise.all([
        this.messages.findOne({
          where: { projectId: p.id },
          order: { createdAt: 'DESC' },
        }),
        this.teamPeople(p),
      ]);
      out.push({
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
      });
    }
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

  /** Newest first, `limit` at a time; pass `before` (ISO time) for older pages. */
  async list(projectId: string, actor: TaskActor, before?: string, limit = 40) {
    await this.loadProject(projectId, actor);
    const take = Math.min(Math.max(Number(limit) || 40, 1), 100);
    const where: any = { projectId };
    if (before) {
      const d = new Date(before);
      if (!Number.isNaN(d.getTime())) where.createdAt = LessThan(d);
    }
    const rows = await this.messages.find({ where, order: { createdAt: 'DESC' }, take });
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

  /** Uploads one file to Cloudinary and returns it ready to attach. */
  async upload(file: Express.Multer.File) {
    if (!file) throw new BadRequestException('No file provided');
    const mime = file.mimetype || 'application/octet-stream';
    const kind = mime.startsWith('image/')
      ? 'image'
      : mime.startsWith('video/')
        ? 'video'
        : mime.startsWith('audio/')
          ? 'audio'
          : 'file';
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
  }

  private cleanAttachments(raw: any): ChatAttachment[] {
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((a) => a && typeof a.url === 'string' && /^https:\/\//.test(a.url))
      .slice(0, MAX_ATTACHMENTS)
      .map((a) => ({
        url: a.url,
        kind: ['image', 'video', 'audio', 'file'].includes(a.kind) ? a.kind : 'file',
        name: String(a.name || 'file').slice(0, 200),
        mime: a.mime ? String(a.mime).slice(0, 120) : null,
        size: Number.isFinite(Number(a.size)) ? Number(a.size) : null,
        publicId: a.publicId ? String(a.publicId) : null,
      }));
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

  /** Managers who are not on the team but have written here, so they see the replies. */
  private async managersInChat(project: Project, known: Set<string>): Promise<string[]> {
    const rows = await this.messages
      .createQueryBuilder('m')
      .select('DISTINCT m.senderUserId', 'userId')
      .where('m.projectId = :id', { id: project.id })
      .getRawMany();
    const ids = rows.map((r) => r.userId).filter((id) => id && !known.has(id));
    if (!ids.length) return [];
    const users = await this.users.find({
      where: { id: In(ids), isActive: true },
      relations: ['company', 'companies', 'roles', 'roles.permissions', 'permissions'],
    });
    const out: string[] = [];
    for (const user of users) {
      const company = [user.company, ...(user.companies || [])].find((c) => c?.id === project.companyId);
      if (!company) continue;
      user.company = company;
      if (this.isMember(project, await this.actor(user))) out.push(user.id);
    }
    return out;
  }

  /** Live update to everyone on the team, and a push to the others. */
  private async fanOut(project: Project, actor: TaskActor, message: any, deleted = false) {
    const team = await this.teamPeople(project);
    const userIds = new Set<string>(team.map((t) => t.userId).filter(Boolean));
    userIds.add(actor.userId);
    for (const userId of await this.managersInChat(project, userIds)) userIds.add(userId);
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
