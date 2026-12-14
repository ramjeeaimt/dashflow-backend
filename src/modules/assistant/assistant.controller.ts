import { Body, Controller, Get, Post, Request, UploadedFiles, UseGuards, UseInterceptors } from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AssistantService } from './assistant.service';

@Controller('assistant')
@UseGuards(JwtAuthGuard)
export class AssistantController {
  constructor(private readonly assistant: AssistantService) {}

  @Get('usage')
  usage(@Request() req) {
    return this.assistant.usageFor(req.user);
  }

  @Post('chat')
  @UseInterceptors(FilesInterceptor('files', 4, { limits: { fileSize: 8 * 1024 * 1024 } }))
  chat(
    @Request() req,
    @Body() body: { message?: string },
    @UploadedFiles() files: Express.Multer.File[],
  ) {
    return this.assistant.chat(req.user, String(body?.message || '').slice(0, 4000), files || []);
  }
}
