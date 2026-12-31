import {
  Controller,
  Post,
  UploadedFile,
  UseInterceptors,
  UseGuards,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { UploadService } from './upload.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import type { Express } from 'express';

/** Files are held in memory while they upload, so each one is capped. */
const IMAGE_LIMIT = { limits: { fileSize: 5 * 1024 * 1024, files: 1 } };
const DOCUMENT_LIMIT = { limits: { fileSize: 10 * 1024 * 1024, files: 1 } };

@Controller('upload')
@UseGuards(JwtAuthGuard)
export class UploadController {
  constructor(private readonly uploadService: UploadService) {}

  @Post('image')
  @UseInterceptors(FileInterceptor('file', IMAGE_LIMIT))
  async uploadImage(@UploadedFile() file: Express.Multer.File) {
    return this.uploadService.uploadImage(file);
  }

  @Post('profileImage')
  @UseInterceptors(FileInterceptor('file', IMAGE_LIMIT))
  async uploadAvatar(@UploadedFile() file: Express.Multer.File) {
    // Standard avatar upload endpoint
    return this.uploadService.uploadImage(file);
  }

  @Post('document')
  @UseInterceptors(FileInterceptor('file', DOCUMENT_LIMIT))
  async uploadDocument(@UploadedFile() file: Express.Multer.File) {
    return this.uploadService.uploadDocument(file);
  }
}
