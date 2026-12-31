import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  Request,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import { TasksService } from './tasks.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AbilitiesGuard } from '../access-control/abilities.guard';
import { CheckAbilities } from '../access-control/abilities.decorator';
import { Action } from '../access-control/ability.factory';

/**
 * Route guards only require `read task` (which every signed-in user has). Who
 * may create, see or change a task is decided in TasksService: assignees and project members can move it along,
 * its creator or anyone with `update task` can edit or delete it.
 *
 * Advanced task board API — list/kanban/calendar data, plus per-task detail,
 * comments, activity log and time tracking. Visibility and assignment are
 * enforced in the service from the resolved actor, so every handler threads
 * `req.user` through `resolveActor` first.
 */
@Controller('tasks')
@UseGuards(JwtAuthGuard, AbilitiesGuard)
export class TasksController {
  constructor(private readonly tasksService: TasksService) {}

  @Get('board-options')
  @CheckAbilities({ action: Action.Read, subject: 'task' })
  async boardOptions(@Request() req: any, @Query('includeInactive') inactive: string) {
    return this.tasksService.boardOptions(await this.tasksService.resolveActor(req.user), inactive === 'true');
  }

  @Get()
  @CheckAbilities({ action: Action.Read, subject: 'task' })
  async list(
    @Query('projectId') projectId: string,
    @Query('assigneeId') assigneeId: string,
    @Query('search') search: string,
    @Query('status') status: string,
    @Query('priority') priority: string,
    @Query('due') due: string,
    @Query('mine') mine: string,
    @Query('group') group: string,
    @Query('includeInactive') includeInactive: string,
    @Request() req: any,
  ) {
    const actor = await this.tasksService.resolveActor(req.user);
    return this.tasksService.findTasks(actor, {
      projectId,
      assigneeId,
      search,
      status,
      priority,
      due,
      mine: mine === 'true' || mine === '1',
      group,
      includeInactive: includeInactive === 'true' || includeInactive === '1',
    });
  }

  // The service checks who may create, so managers by role name are included.
  @Post()
  @CheckAbilities({ action: Action.Read, subject: 'task' })
  async create(@Body() data: any, @Request() req: any) {
    if (!data?.title || !String(data.title).trim()) {
      throw new BadRequestException('Task title is required.');
    }
    const actor = await this.tasksService.resolveActor(req.user);
    return this.tasksService.createTask(data, actor);
  }

  @Get(':id')
  @CheckAbilities({ action: Action.Read, subject: 'task' })
  async detail(@Param('id') id: string, @Request() req: any) {
    const actor = await this.tasksService.resolveActor(req.user);
    return this.tasksService.getTaskDetail(id, actor);
  }

  @Put(':id')
  @CheckAbilities({ action: Action.Read, subject: 'task' })
  async update(@Param('id') id: string, @Body() data: any, @Request() req: any) {
    const actor = await this.tasksService.resolveActor(req.user);
    return this.tasksService.updateTask(id, data, actor);
  }

  // Kanban drag: move a card to a column at a position.
  @Patch(':id/move')
  @CheckAbilities({ action: Action.Read, subject: 'task' })
  async move(
    @Param('id') id: string,
    @Body() body: { status: string; order?: number; beforeId?: string | null },
    @Request() req: any,
  ) {
    const actor = await this.tasksService.resolveActor(req.user);
    return this.tasksService.moveTask(id, body?.status, body?.order ?? 0, actor, body?.beforeId ?? null);
  }

  // Assignee response: accept or decline a task (initially pending).
  @Patch(':id/respond')
  @CheckAbilities({ action: Action.Read, subject: 'task' })
  async respond(
    @Param('id') id: string,
    @Body() body: { acceptance: string },
    @Request() req: any,
  ) {
    const actor = await this.tasksService.resolveActor(req.user);
    return this.tasksService.respondToTask(id, body?.acceptance, actor);
  }

  @Delete(':id')
  @CheckAbilities({ action: Action.Read, subject: 'task' })
  async remove(@Param('id') id: string, @Request() req: any) {
    const actor = await this.tasksService.resolveActor(req.user);
    return this.tasksService.deleteTask(id, actor);
  }

  @Get(':id/comments')
  @CheckAbilities({ action: Action.Read, subject: 'task' })
  async comments(@Param('id') id: string, @Request() req: any) {
    const actor = await this.tasksService.resolveActor(req.user);
    return this.tasksService.getComments(id, actor);
  }

  @Post(':id/comments')
  @CheckAbilities({ action: Action.Read, subject: 'task' })
  async addComment(@Param('id') id: string, @Body() body: { content: string }, @Request() req: any) {
    if (!body?.content || !String(body.content).trim()) {
      throw new BadRequestException('Comment cannot be empty.');
    }
    const actor = await this.tasksService.resolveActor(req.user);
    return this.tasksService.addComment(id, body.content, actor);
  }

  @Get(':id/activity')
  @CheckAbilities({ action: Action.Read, subject: 'task' })
  async activity(@Param('id') id: string, @Request() req: any) {
    const actor = await this.tasksService.resolveActor(req.user);
    return this.tasksService.getActivity(id, actor);
  }

  @Get(':id/time-logs')
  @CheckAbilities({ action: Action.Read, subject: 'task' })
  async timeLogs(@Param('id') id: string, @Request() req: any) {
    const actor = await this.tasksService.resolveActor(req.user);
    return this.tasksService.getTimeLogs(id, actor);
  }

  @Post(':id/time-logs')
  @CheckAbilities({ action: Action.Read, subject: 'task' })
  async logTime(@Param('id') id: string, @Body() data: any, @Request() req: any) {
    const actor = await this.tasksService.resolveActor(req.user);
    return this.tasksService.logTime(id, data, actor);
  }
}
