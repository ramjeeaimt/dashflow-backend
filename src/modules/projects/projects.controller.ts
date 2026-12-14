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
} from '@nestjs/common';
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
  createClient(@Body() data: any) {
    return this.projectsService.createClient(data);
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
    if (req.user?.company?.id && !data.companyId) {
      data.companyId = req.user.company.id;
    }
    return this.projectsService.createProject(data);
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
  @CheckAbilities({ action: Action.Create, subject: 'task' })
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
  findOneProject(@Param('id') id: string) {
    return this.projectsService.findOneProjectDetailed(id);
  }

  @Put(':id')
  @CheckAbilities({ action: Action.Update, subject: 'project' })
  updateProject(@Param('id') id: string, @Body() data: any, @Request() req: any) {
    if (req.user?.company?.id && !data.companyId) {
      data.companyId = req.user.company.id;
    }
    return this.projectsService.updateProject(id, data);
  }

  @Delete(':id')
  @CheckAbilities({ action: Action.Delete, subject: 'project' })
  deleteProject(@Param('id') id: string) {
    return this.projectsService.deleteProject(id);
  }
}
