import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Request,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Express } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AbilitiesGuard } from '../access-control/abilities.guard';
import { CheckAbilities } from '../access-control/abilities.decorator';
import { Action } from '../access-control/ability.factory';
import { ProjectChatService } from './project-chat.service';
import { CHAT_UPLOAD_MAX_BYTES } from './chat-files';

/**
 * Project team chat. Uses the `task` read ability (every employee has it);
 * the service then limits each person to the projects they are on.
 */
@Controller('chat')
@UseGuards(JwtAuthGuard, AbilitiesGuard)
export class ProjectChatController {
  constructor(private readonly chat: ProjectChatService) {}

  @Get('projects')
  @CheckAbilities({ action: Action.Read, subject: 'task' })
  async myProjects(@Request() req: any) {
    return this.chat.myProjects(await this.chat.actor(req.user));
  }

  @Get('projects/:projectId')
  @CheckAbilities({ action: Action.Read, subject: 'task' })
  async project(@Param('projectId', ParseUUIDPipe) projectId: string, @Request() req: any) {
    return this.chat.projectInfo(projectId, await this.chat.actor(req.user));
  }

  @Get('projects/:projectId/messages')
  @CheckAbilities({ action: Action.Read, subject: 'task' })
  async list(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @Query('before') before: string,
    @Query('limit') limit: string,
    @Query('beforeId') beforeId: string,
    @Request() req: any,
  ) {
    return this.chat.list(projectId, await this.chat.actor(req.user), before, Number(limit) || 40, beforeId);
  }

  @Post('projects/:projectId/messages')
  @CheckAbilities({ action: Action.Read, subject: 'task' })
  async send(@Param('projectId', ParseUUIDPipe) projectId: string, @Body() body: any, @Request() req: any) {
    return this.chat.send(projectId, await this.chat.actor(req.user), body);
  }

  @Delete('messages/:id')
  @CheckAbilities({ action: Action.Read, subject: 'task' })
  async remove(@Param('id', ParseUUIDPipe) id: string, @Request() req: any) {
    return this.chat.remove(id, await this.chat.actor(req.user));
  }

  /**
   * Photo, video, audio, PDF or document (see chat-files.ts for the list and
   * limits). Send `projectId` with the file; the person must be on that team.
   */
  @Post('upload')
  @CheckAbilities({ action: Action.Read, subject: 'task' })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: CHAT_UPLOAD_MAX_BYTES, files: 1 } }))
  async upload(
    @UploadedFile() file: Express.Multer.File,
    @Body('projectId') projectId: string,
    @Query('projectId') projectIdQuery: string,
    @Request() req: any,
  ) {
    return this.chat.upload(file, await this.chat.actor(req.user), projectId || projectIdQuery);
  }
}
