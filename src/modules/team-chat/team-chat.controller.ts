import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Request,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CloudinaryService } from '../cloudinary/cloudinary.service';
import { TeamChatService } from './team-chat.service';

const companyOf = (req: any): string => {
  const id = req.user?.company?.id;
  if (!id) throw new BadRequestException('Your account is not linked to a company.');
  return id;
};

@Controller('team-chat')
@UseGuards(JwtAuthGuard)
export class TeamChatController {
  constructor(
    private readonly service: TeamChatService,
    private readonly cloudinary: CloudinaryService,
  ) {}

  @Get('bootstrap')
  bootstrap(@Request() req: any) {
    return this.service.getBootstrap(companyOf(req), req.user);
  }

  @Post('channels')
  createChannel(@Body() body: any, @Request() req: any) {
    return this.service.createChannel(companyOf(req), req.user, body);
  }

  @Post('dm')
  openDm(@Body() body: { targetUserId: string }, @Request() req: any) {
    return this.service.openDm(companyOf(req), req.user, body?.targetUserId);
  }

  @Get('channels/:id')
  channelDetail(@Param('id', ParseUUIDPipe) id: string, @Request() req: any) {
    return this.service.getChannelDetail(companyOf(req), id, req.user.id);
  }

  @Patch('channels/:id')
  updateChannel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: { name?: string; description?: string; topic?: string; isArchived?: boolean },
    @Request() req: any,
  ) {
    return this.service.updateChannel(companyOf(req), id, req.user.id, body);
  }

  @Patch('channels/:id/preferences')
  preferences(@Param('id', ParseUUIDPipe) id: string, @Body() body: { isStarred?: boolean; isMuted?: boolean }, @Request() req: any) {
    return this.service.updatePreferences(companyOf(req), id, req.user.id, body);
  }

  @Delete('channels/:id/members/:userId')
  removeMember(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Request() req: any,
  ) {
    return this.service.removeMember(companyOf(req), id, req.user.id, userId);
  }

  @Get('channels/:id/members')
  getMembers(@Param('id', ParseUUIDPipe) id: string, @Request() req: any) {
    return this.service.getChannelMembers(companyOf(req), id, req.user.id);
  }

  @Post('channels/:id/members')
  addMembers(@Param('id', ParseUUIDPipe) id: string, @Body() body: { userIds: string[] }, @Request() req: any) {
    return this.service.addMembers(companyOf(req), id, req.user.id, body?.userIds || []);
  }

  @Get('channels/:id/messages')
  getMessages(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('parentId') parentId?: string,
    @Query('search') search?: string,
    @Query('before') before?: string,
    @Query('pinnedOnly') pinnedOnly?: string,
    @Query('filesOnly') filesOnly?: string,
    @Query('messageId') messageId?: string,
    @Request() req?: any,
  ) {
    return this.service.getMessages(companyOf(req), id, req.user.id, {
      parentId, search, before, messageId, pinnedOnly: pinnedOnly === 'true', filesOnly: filesOnly === 'true',
    });
  }

  @Post('channels/:id/messages')
  sendMessage(@Param('id', ParseUUIDPipe) id: string, @Body() body: any, @Request() req: any) {
    return this.service.sendMessage(companyOf(req), id, req.user, body);
  }

  @Post('upload')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 50 * 1024 * 1024 } }))
  async upload(@UploadedFile() file: Express.Multer.File) {
    if (!file) throw new BadRequestException('File is required.');
    const res = await this.cloudinary.uploadAnyFile(file);
    return {
      url: res.secure_url,
      name: file.originalname,
      mimeType: file.mimetype,
      size: file.size,
    };
  }

  @Patch('messages/:id')
  updateMessage(@Param('id', ParseUUIDPipe) id: string, @Body() body: any, @Request() req: any) {
    return this.service.updateMessage(companyOf(req), id, req.user, body);
  }

  @Delete('messages/:id')
  deleteMessage(@Param('id', ParseUUIDPipe) id: string, @Request() req: any) {
    return this.service.deleteMessage(companyOf(req), id, req.user);
  }

  @Post('messages/:id/reactions')
  toggleReaction(@Param('id', ParseUUIDPipe) id: string, @Body() body: { emoji: string }, @Request() req: any) {
    return this.service.toggleReaction(companyOf(req), id, req.user.id, body?.emoji);
  }
}
