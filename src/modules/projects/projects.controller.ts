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
  Request,
  NotFoundException,
  ParseUUIDPipe,
} from '@nestjs/common';
import { companyIdOf, isPlatformAdmin } from '../../common/platform';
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
    const isSuperAdmin = ['admin@difmo.com', 'info@difmo.com', 'hello@system.com'].includes(user.email);
    const finalCompanyId = (!isSuperAdmin && user.company?.id) ? user.company.id : companyId;
    return this.projectsService.findAllClients(finalCompanyId);
  }

  // Projects
  @Post()
  @CheckAbilities({ action: Action.Create, subject: 'project' })
  createProject(@Body() data: any, @Request() req: any) {
    return this.projectsService.createProject(this.inOwnCompany(data, req.user));
  }

  @Get()
  @CheckAbilities({ action: Action.Read, subject: 'project' })
  findAllProjects(@Query('companyId') companyId: string, @Request() req: any) {
    const user = req.user;
    const isSuperAdmin = ['admin@difmo.com', 'info@difmo.com', 'hello@system.com'].includes(user.email);
    const finalCompanyId = (!isSuperAdmin && user.company?.id) ? user.company.id : companyId;
    return this.projectsService.findAllProjects(finalCompanyId);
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
    return this.projectsService.findOneProjectDetailed(id);
  }

  @Put(':id')
  @CheckAbilities({ action: Action.Update, subject: 'project' })
  async updateProject(@Param('id', ParseUUIDPipe) id: string, @Body() data: any, @Request() req: any) {
    await this.assertOwnProject(id, req.user);
    // A project never moves to another company.
    const { companyId, company, ...changes } = data || {};
    return this.projectsService.updateProject(id, changes);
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
    return { ...data, companyId: requested || companyIdOf(user) };
  }
}
