import { Controller, Get, Body, Param, Query, Patch, UseGuards, Request } from '@nestjs/common';
import { JobsService } from './jobs.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AbilitiesGuard } from '../access-control/abilities.guard';
import { CheckAbilities } from '../access-control/abilities.decorator';
import { Action } from '../access-control/ability.factory';
import { jobScope } from './jobs.controller';

@Controller('applications')
@UseGuards(JwtAuthGuard, AbilitiesGuard)
export class ApplicationsController {
  constructor(private readonly jobsService: JobsService) {}

  @Get()
  @CheckAbilities({ action: Action.Read, subject: 'job' })
  listApplications(@Query() q: any, @Request() req: any) {
    return this.jobsService.listApplications(q, jobScope(req.user));
  }

  @Patch(':id/status')
  @CheckAbilities({ action: Action.Update, subject: 'job' })
  updateAppStatus(@Param('id') id: string, @Body() body: any, @Request() req: any) {
    return this.jobsService.updateApplicationStatus(id, body?.status, jobScope(req.user));
  }
}
