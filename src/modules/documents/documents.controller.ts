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
  UploadedFiles,
  UseGuards,
  UseInterceptors,
  ValidationPipe,
} from '@nestjs/common';
import { AnyFilesInterceptor } from '@nestjs/platform-express';
import type { Express } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AbilitiesGuard } from '../access-control/abilities.guard';
import { CheckAbilities } from '../access-control/abilities.decorator';
import { Action } from '../access-control/ability.factory';
import { DocumentsService } from './documents.service';
import {
  CreateDocumentBrandDto,
  CreateDocumentDto,
  PublishDocumentDto,
  UpdateDocumentBrandDto,
  UpdateDocumentDto,
} from './dto/documents.dto';

const Valid = new ValidationPipe({ whitelist: true, transform: true });

// Creating and sending documents about people needs the same right as editing employees.
const ManageDocuments = () => CheckAbilities({ action: Action.Update, subject: 'employee' });

@Controller('documents')
@UseGuards(JwtAuthGuard, AbilitiesGuard)
export class DocumentsController {
  constructor(private readonly service: DocumentsService) {}

  // ── Employee self-service ──────────────────────────────────────────────

  @Get('me')
  mine(@Request() req: any) {
    return this.service.mine(req.user);
  }

  @Get('me/policies/:id')
  myPolicy(@Request() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.myPolicy(req.user, id);
  }

  @Post('me/policies/:id/acknowledge')
  acknowledgePolicy(@Request() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.acknowledgePolicy(req.user, id);
  }

  @Get('me/received/:id')
  myReceived(@Request() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.myReceived(req.user, id);
  }

  @Post('me/received/:id/acknowledge')
  acknowledgeReceived(@Request() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.acknowledgeReceived(req.user, id);
  }

  // ── Admin / HR ─────────────────────────────────────────────────────────

  @Get('recipients')
  @ManageDocuments()
  recipients(@Request() req: any) {
    return this.service.recipients(req.user);
  }

  @Get('brands')
  @ManageDocuments()
  listBrands(@Request() req: any) {
    return this.service.listBrands(req.user);
  }

  @Post('brands')
  @ManageDocuments()
  createBrand(@Request() req: any, @Body(Valid) dto: CreateDocumentBrandDto) {
    return this.service.createBrand(req.user, dto);
  }

  @Patch('brands/:id')
  @ManageDocuments()
  updateBrand(
    @Request() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(Valid) dto: UpdateDocumentBrandDto,
  ) {
    return this.service.updateBrand(req.user, id, dto);
  }

  @Patch('brands/:id/activate')
  @ManageDocuments()
  activateBrand(@Request() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.activateBrand(req.user, id);
  }

  @Delete('brands/:id')
  @ManageDocuments()
  removeBrand(@Request() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.removeBrand(req.user, id);
  }

  @Get('deliveries')
  @ManageDocuments()
  deliveries(@Request() req: any, @Query() query: any) {
    return this.service.deliveries(req.user, query);
  }

  @Patch('deliveries/:id/revoke')
  @ManageDocuments()
  revoke(@Request() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.revoke(req.user, id);
  }

  @Get()
  @ManageDocuments()
  list(@Request() req: any, @Query() query: any) {
    return this.service.list(req.user, query);
  }

  @Post()
  @ManageDocuments()
  create(@Request() req: any, @Body(Valid) dto: CreateDocumentDto) {
    return this.service.create(req.user, dto);
  }

  @Get(':id')
  @ManageDocuments()
  findOne(@Request() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.findOne(req.user, id);
  }

  @Patch(':id')
  @ManageDocuments()
  update(@Request() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(Valid) dto: UpdateDocumentDto) {
    return this.service.update(req.user, id, dto);
  }

  @Post(':id/duplicate')
  @ManageDocuments()
  duplicate(@Request() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.duplicate(req.user, id);
  }

  @Delete(':id')
  @ManageDocuments()
  remove(@Request() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.remove(req.user, id);
  }

  @Patch(':id/publish')
  @ManageDocuments()
  publish(@Request() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(Valid) dto: PublishDocumentDto) {
    return this.service.publish(req.user, id, dto);
  }

  @Get(':id/acknowledgements')
  @ManageDocuments()
  acknowledgements(@Request() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.acknowledgements(req.user, id);
  }

  /**
   * multipart/form-data: `payload` (JSON of SendDocumentDto) plus one PDF per
   * recipient, named by that recipient's `pdfField`. Plain JSON also works.
   */
  @Post(':id/send')
  @ManageDocuments()
  @UseInterceptors(
    AnyFilesInterceptor({
      limits: { fileSize: 5 * 1024 * 1024, files: 200, fieldSize: 8 * 1024 * 1024 },
    }),
  )
  async send(
    @Request() req: any,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: any,
    @UploadedFiles() files: Express.Multer.File[],
  ) {
    // All PDFs together stay small enough to hold in memory (DOCUMENT_SEND_MAX_MB, default 60).
    const capMb = Number(process.env.DOCUMENT_SEND_MAX_MB) > 0 ? Number(process.env.DOCUMENT_SEND_MAX_MB) : 60;
    const total = (files || []).reduce((sum, f) => sum + (f?.size || f?.buffer?.length || 0), 0);
    if (total > capMb * 1024 * 1024) {
      throw new BadRequestException(`The PDFs add up to more than ${capMb} MB. Send to fewer people at a time.`);
    }
    const dto = await this.service.parseSendPayload(body);
    return this.service.send(req.user, id, dto, files || [], req.headers?.origin);
  }
}

/** The no-login link sent by email: /api/shared-documents/:token */
@Controller('shared-documents')
export class SharedDocumentsController {
  constructor(private readonly service: DocumentsService) {}

  @Get(':token')
  byToken(@Param('token') token: string) {
    return this.service.byToken(token);
  }
}
