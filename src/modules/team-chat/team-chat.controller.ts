import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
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

@Controller('team-chat')
@UseGuards(JwtAuthGuard)
export class TeamChatController {
  constructor(
    private readonly service: TeamChatService,
    private readonly cloudinary: CloudinaryService,
  ) {}

  @Get('bootstrap')
  bootstrap(@Request() req: any) {
    return this.service.getBootstrap(req.user.company.id, req.user);
  }

  @Post('channels')
  createChannel(@Body() body: any, @Request() req: any) {
    return this.service.createChannel(req.user.company.id, req.user, body);
  }

  @Post('dm')
  openDm(@Body() body: { targetUserId: string }, @Request() req: any) {
    return this.service.openDm(req.user.company.id, req.user, body?.targetUserId);
  }

  @Get('channels/:id/members')
  getMembers(@Param('id') id: string, @Request() req: any) {
    return this.service.getChannelMembers(req.user.company.id, id, req.user.id);
  }

  @Post('channels/:id/members')
  addMembers(@Param('id') id: string, @Body() body: { userIds: string[] }, @Request() req: any) {
    return this.service.addMembers(req.user.company.id, id, req.user.id, body?.userIds || []);
  }

  @Get('channels/:id/messages')
  getMessages(
    @Param('id') id: string,
    @Query('parentId') parentId?: string,
    @Query('search') search?: string,
    @Request() req?: any,
  ) {
    return this.service.getMessages(req.user.company.id, id, req.user.id, { parentId, search });
  }

  @Post('channels/:id/messages')
  sendMessage(@Param('id') id: string, @Body() body: any, @Request() req: any) {
    return this.service.sendMessage(req.user.company.id, id, req.user, body);
  }

  @Post('upload')
  @UseInterceptors(FileInterceptor('file'))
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
  updateMessage(@Param('id') id: string, @Body() body: any, @Request() req: any) {
    return this.service.updateMessage(req.user.company.id, id, req.user, body);
  }

  @Delete('messages/:id')
  deleteMessage(@Param('id') id: string, @Request() req: any) {
    return this.service.deleteMessage(req.user.company.id, id, req.user);
  }

  @Post('messages/:id/reactions')
  toggleReaction(@Param('id') id: string, @Body() body: { emoji: string }, @Request() req: any) {
    return this.service.toggleReaction(req.user.company.id, id, req.user.id, body?.emoji);
  }
}
