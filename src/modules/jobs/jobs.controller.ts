import { Controller, Post, Get, Body, Param, Query, Patch, UseGuards, Delete, Request } from '@nestjs/common';
import { JobsService } from './jobs.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AbilitiesGuard } from '../access-control/abilities.guard';
import { CheckAbilities } from '../access-control/abilities.decorator';
import { Action } from '../access-control/ability.factory';
import { companyIdOf, isPlatformAdmin } from '../../common/platform';

/** Who is asking: their own company's jobs only, platform admins all. */
export const jobScope = (user: any) => ({ platform: isPlatformAdmin(user), companyId: companyIdOf(user) });

@Controller('jobs')
@UseGuards(JwtAuthGuard, AbilitiesGuard)
export class JobsController {
  constructor(private readonly jobsService: JobsService) {}

  @Post()
  @CheckAbilities({ action: Action.Create, subject: 'job' })
  createJob(@Body() body: any, @Request() req: any) {
    return this.jobsService.createJob(body, jobScope(req.user));
  }

  @Get()
  @CheckAbilities({ action: Action.Read, subject: 'job' })
  listJobs(@Query() q: any, @Request() req: any) {
    return this.jobsService.listJobs(q, jobScope(req.user));
  }

  // Fixed paths before ':id', so "applications" and "messages" are not read as an id.
  @Get('applications')
  @CheckAbilities({ action: Action.Read, subject: 'job' })
  listApplications(@Query() q: any, @Request() req: any) {
    return this.jobsService.listApplications(q, jobScope(req.user));
  }

  @Patch('applications/:id/status')
  @CheckAbilities({ action: Action.Update, subject: 'job' })
  updateAppStatus(@Param('id') id: string, @Body() body: any, @Request() req: any) {
    return this.jobsService.updateApplicationStatus(id, body?.status, jobScope(req.user));
  }

  @Post('messages')
  @CheckAbilities({ action: Action.Update, subject: 'job' })
  createMessage(@Body() body: any, @Request() req: any) {
    return this.jobsService.createMessage(body, jobScope(req.user));
  }

  @Get('messages')
  @CheckAbilities({ action: Action.Read, subject: 'job' })
  listMessages(@Query() q: any, @Request() req: any) {
    return this.jobsService.listMessages(q, jobScope(req.user));
  }

  @Get(':id')
  @CheckAbilities({ action: Action.Read, subject: 'job' })
  getJob(@Param('id') id: string, @Request() req: any) {
    return this.jobsService.getJob(id, jobScope(req.user));
  }

  @Patch(':id')
  @CheckAbilities({ action: Action.Update, subject: 'job' })
  updateJob(@Param('id') id: string, @Body() body: any, @Request() req: any) {
    return this.jobsService.updateJob(id, body, jobScope(req.user));
  }

  @Delete(':id')
  @CheckAbilities({ action: Action.Delete, subject: 'job' })
  deleteJob(@Param('id') id: string, @Request() req: any) {
    return this.jobsService.deleteJob(id, jobScope(req.user));
  }

  @Post(':id/applications')
  @CheckAbilities({ action: Action.Update, subject: 'job' })
  async createApplication(@Param('id') id: string, @Body() body: any, @Request() req: any) {
    await this.jobsService.getJob(id, jobScope(req.user));
    return this.jobsService.createApplication(id, body);
  }
}
