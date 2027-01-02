import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Put,
  Delete,
  Query,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
  Request,
  NotFoundException,
  ForbiddenException,
  ParseUUIDPipe,
} from '@nestjs/common';
import { companyIdOf, isCompanyAdmin, isPlatformAdmin } from '../../common/platform';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Express } from 'express';
import { randomUUID } from 'crypto';
import { CloudinaryService } from '../cloudinary/cloudinary.service';
import { ProjectsService } from './projects.service';
import { TasksService } from './tasks.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AbilitiesGuard } from '../access-control/abilities.guard';
import { CheckAbilities } from '../access-control/abilities.decorator';
import { Action } from '../access-control/ability.factory';

@Controller('projects')
@UseGuards(JwtAuthGuard, AbilitiesGuard)
export class ProjectsController {
  constructor(
    private readonly projectsService: ProjectsService,
    private readonly tasksService: TasksService,
    private readonly cloudinary: CloudinaryService,
  ) { }

  // Clients
  @Post('clients')
  @CheckAbilities({ action: Action.Create, subject: 'client' })
  createClient(@Body() data: any, @Request() req: any) {
    return this.projectsService.createClient(this.inOwnCompany(data, req.user));
  }

  @Get('clients')
  @CheckAbilities({ action: Action.Read, subject: 'client' })
  findAllClients(@Query('companyId') companyId: string, @Request() req: any) {
    const user = req.user;
    const isSuperAdmin = isPlatformAdmin(user);
    const finalCompanyId = (isSuperAdmin && companyId) || companyIdOf(user);
    if (!finalCompanyId) return [];
    return this.projectsService.findAllClients(finalCompanyId);
  }

  /** One client of the caller's company with its invoices (project details modal). */
  @Get('clients/:id')
  @CheckAbilities({ action: Action.Read, subject: 'client' })
  findOneClient(@Param('id') id: string, @Request() req: any) {
    const companyId = companyIdOf(req.user);
    if (!companyId) throw new NotFoundException('Client not found');
    return this.projectsService.findClientWithInvoices(id, companyId);
  }

  // Projects
  @Post()
  @CheckAbilities({ action: Action.Create, subject: 'project' })
  createProject(@Body() data: any, @Request() req: any) {
    return this.projectsService.createProject(this.inOwnCompany(data, req.user));
  }

  @Get()
  @CheckAbilities({ action: Action.Read, subject: 'project' })
  async findAllProjects(
    @Query('companyId') companyId: string,
    @Query('includeInactive') includeInactive: string,
    @Query('view') view: string,
    @Query('search') search: string,
    @Query('phase') phase: string,
    @Query('deadlineStatus') deadlineStatus: string,
    @Query('budget') budget: string,
    @Query('projectType') projectType: string,
    @Query('sort') sort: string,
    @Request() req: any,
  ) {
    const user = req.user;
    const isSuperAdmin = isPlatformAdmin(user);
    const finalCompanyId = (isSuperAdmin && companyId) || companyIdOf(user);
    if (!finalCompanyId) return [];
    const fullAccess = isSuperAdmin || isCompanyAdmin(user) || this.tasksService.canManageProjects(user);
    const projects = await this.projectsService.findAllProjects(
      finalCompanyId,
      fullAccess && (includeInactive === 'true' || includeInactive === '1' || view === 'completed' || view === 'all'),
      { view, search, phase, deadlineStatus, budget, projectType, sort },
    );
    if (fullAccess) return projects;
    const actor = await this.tasksService.resolveActor(user);
    if (!actor.employeeId) return [];
    const allowedIds = new Set(
      await this.tasksService.projectIdsForEmployee(actor.employeeId, finalCompanyId),
    );
    return projects.filter(p => allowedIds.has(p.id)).map(p => this.employeeProject(p));
  }

  private employeeProject(p: Awaited<ReturnType<ProjectsService['findAllProjects']>>[number]) {
    const { id, projectName, description, phase, status, assigningDate, deadline,
      teamSize, daysRemaining, isOverdue, health, derivedStatus } = p;
    return { limitedView: true, id, projectName, description, phase, status, assigningDate, deadline,
      teamSize, daysRemaining, isOverdue, health, derivedStatus,
      assignedEmployees: p.assignedEmployees.map(({ id, name, avatar }: { id: string; name: string; avatar: string }) => ({ id, name, avatar })),
    };
  }

  @Get('mine')
  @CheckAbilities({ action: Action.Read, subject: 'project' })
  async myProjects(@Request() req: any) {
    const actor = await this.tasksService.resolveActor(req.user);
    return this.tasksService.myProjects(actor);
  }

  // Tasks (MUST be before parameterized `:id` routes to avoid swallowing).
  // Kept for the mobile app; they run through TasksService so they get the same
  // company scoping, visibility rules, status mapping and activity log as /tasks.
  @Post('tasks')
  @CheckAbilities({ action: Action.Read, subject: 'task' })
  async createTask(@Body() data: any, @Request() req: any) {
    const actor = await this.tasksService.resolveActor(req.user);
    return this.tasksService.createTask(data || {}, actor);
  }

  @Get('tasks/alarm')
  @CheckAbilities({ action: Action.Read, subject: 'task' })
  async taskAlarm(@Request() req: any) {
    const actor = await this.tasksService.resolveActor(req.user);
    return this.tasksService.getMyAlarm(actor.userId);
  }

  @Get('tasks/company')
  @CheckAbilities({ action: Action.Read, subject: 'task' })
  async findAllTasksByCompany(@Request() req: any) {
    const actor = await this.tasksService.resolveActor(req.user);
    return this.tasksService.findTasks(actor);
  }

  @Get('tasks')
  @CheckAbilities({ action: Action.Read, subject: 'task' })
  async findAllTasks(@Query('projectId') projectId: string, @Request() req: any) {
    const actor = await this.tasksService.resolveActor(req.user);
    return this.tasksService.findTasks(actor, { projectId });
  }

  @Put('tasks/:id')
  @CheckAbilities({ action: Action.Read, subject: 'task' })
  async updateTask(@Param('id') id: string, @Body() data: any, @Request() req: any) {
    const actor = await this.tasksService.resolveActor(req.user);
    return this.tasksService.updateTask(id, data || {}, actor);
  }

  // Parameterized project routes (AFTER static routes)
  @Get(':id')
  @CheckAbilities({ action: Action.Read, subject: 'project' })
  async findOneProject(@Param('id', ParseUUIDPipe) id: string, @Request() req: any) {
    await this.assertOwnProject(id, req.user);
    const fullAccess = isPlatformAdmin(req.user) || isCompanyAdmin(req.user) || this.tasksService.canManageProjects(req.user);
    if (!fullAccess) {
      const actor = await this.tasksService.resolveActor(req.user);
      const ids = await this.tasksService.projectIdsForEmployee(actor.employeeId, actor.companyId);
      if (!ids.includes(id)) throw new NotFoundException('Project not found');
    }
    const project = await this.projectsService.findOneProjectDetailed(id);
    return fullAccess || !project ? project : this.employeeProject(project);
  }

  @Put(':id')
  @CheckAbilities({ action: Action.Update, subject: 'project' })
  async updateProject(@Param('id', ParseUUIDPipe) id: string, @Body() data: any, @Request() req: any) {
    await this.assertOwnProject(id, req.user);
    // A project never moves to another company.
    const { companyId, company, client, ...changes } = data || {};
    return this.projectsService.updateProject(id, changes);
  }

  @Post(':id/attachments')
  @CheckAbilities({ action: Action.Update, subject: 'project' })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 15 * 1024 * 1024 } }))
  async uploadAttachment(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: Express.Multer.File,
    @Request() req: any,
  ) {
    await this.assertOwnProject(id, req.user);
    if (!file) throw new BadRequestException('File is required');
    const uploaded: any = await this.cloudinary.uploadAnyFile(file, 'dashflow/projects');
    return this.projectsService.addAttachment(id, {
      id: randomUUID(),
      name: file.originalname,
      url: uploaded.secure_url,
      publicId: uploaded.public_id,
      mimeType: file.mimetype,
      size: file.size,
      uploadedAt: new Date().toISOString(),
    });
  }

  @Delete(':id/attachments/:attachmentId')
  @CheckAbilities({ action: Action.Update, subject: 'project' })
  async deleteAttachment(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('attachmentId') attachmentId: string,
    @Request() req: any,
  ) {
    await this.assertOwnProject(id, req.user);
    return this.projectsService.removeAttachment(id, attachmentId);
  }

  @Delete(':id')
  @CheckAbilities({ action: Action.Delete, subject: 'project' })
  async deleteProject(@Param('id', ParseUUIDPipe) id: string, @Request() req: any) {
    await this.assertOwnProject(id, req.user);
    return this.projectsService.deleteProject(id);
  }

  private async assertOwnProject(id: string, user: any) {
    const project = await this.projectsService.findOneProject(id);
    if (!project || (!isPlatformAdmin(user) && project.companyId !== companyIdOf(user))) {
      throw new NotFoundException('Project not found');
    }
  }

  /** New records go into the caller's company; only the platform may name another. */
  private inOwnCompany(data: any, user: any) {
    const requested = isPlatformAdmin(user) ? data?.companyId : null;
    const companyId = requested || companyIdOf(user);
    if (!companyId) throw new ForbiddenException('No active company.');
    const { id, company, client, ...fields } = data || {};
    return { ...fields, companyId };
  }
}
