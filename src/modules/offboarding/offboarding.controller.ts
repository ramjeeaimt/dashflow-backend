import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Request,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AbilitiesGuard } from '../access-control/abilities.guard';
import { CheckAbilities } from '../access-control/abilities.decorator';
import { Action } from '../access-control/ability.factory';
import { OffboardingService } from './offboarding.service';
import {
  ApproveExitDto,
  ChecklistUpdateDto,
  CompleteExitDto,
  DecisionNoteDto,
  InitiateExitDto,
  ResignDto,
  UpdateExitDto,
} from './dto/offboarding.dto';

// Strip unknown fields and validate every body on these routes
const Valid = new ValidationPipe({ whitelist: true, transform: true });

// Managing someone else's exit needs the same right as editing employees.
const ManageExits = () => CheckAbilities({ action: Action.Update, subject: 'employee' });

@Controller('offboarding')
@UseGuards(JwtAuthGuard, AbilitiesGuard)
export class OffboardingController {
  constructor(private readonly service: OffboardingService) {}

  // ── Employee self-service ──────────────────────────────────────────────

  @Get('me')
  getMine(@Request() req: any) {
    return this.service.getMine(req.user);
  }

  @Post('resign')
  resign(@Request() req: any, @Body(Valid) dto: ResignDto) {
    return this.service.resign(req.user, dto);
  }

  @Patch(':id/withdraw')
  withdraw(@Request() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.withdraw(req.user, id);
  }

  // ── Admin / HR ─────────────────────────────────────────────────────────

  @Get()
  @ManageExits()
  findAll(@Request() req: any, @Query() query: any) {
    return this.service.findAll(req.user, query);
  }

  @Get('stats')
  @ManageExits()
  stats(@Request() req: any, @Query('companyId') companyId?: string) {
    return this.service.stats(req.user, companyId);
  }

  // Own exit or (for admins) any exit in the company — checked in the service
  @Get(':id')
  findOne(@Request() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.findOne(req.user, id);
  }

  @Post()
  @ManageExits()
  initiate(@Request() req: any, @Body(Valid) dto: InitiateExitDto) {
    return this.service.initiate(req.user, dto);
  }

  @Patch(':id/approve')
  @ManageExits()
  approve(@Request() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(Valid) dto: ApproveExitDto) {
    return this.service.approve(req.user, id, dto);
  }

  @Patch(':id/reject')
  @ManageExits()
  reject(@Request() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(Valid) dto: DecisionNoteDto) {
    return this.service.reject(req.user, id, dto);
  }

  @Patch(':id/cancel')
  @ManageExits()
  cancel(@Request() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(Valid) dto: DecisionNoteDto) {
    return this.service.cancel(req.user, id, dto);
  }

  @Patch(':id/checklist')
  @ManageExits()
  updateChecklist(@Request() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(Valid) dto: ChecklistUpdateDto) {
    return this.service.updateChecklist(req.user, id, dto);
  }

  @Get(':id/encashment')
  @ManageExits()
  encashment(@Request() req: any, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.encashmentSuggestion(req.user, id);
  }

  @Patch(':id/complete')
  @ManageExits()
  complete(@Request() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(Valid) dto: CompleteExitDto) {
    return this.service.complete(req.user, id, dto);
  }

  @Patch(':id')
  @ManageExits()
  update(@Request() req: any, @Param('id', ParseUUIDPipe) id: string, @Body(Valid) dto: UpdateExitDto) {
    return this.service.update(req.user, id, dto);
  }
}
