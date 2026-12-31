import { Controller, Get, Post, Query, Body, Param, ParseUUIDPipe, UseGuards } from '@nestjs/common';
import { RateLimit, RateLimitGuard } from '../auth/rate-limit.guard';
import { JobsService } from './jobs.service';

/**
 * The public careers site: no login. It may only list open jobs, read one,
 * and apply. Managing jobs and reading applications needs a login (/jobs).
 */
@Controller('public/jobs')
export class PublicJobsController {
  constructor(private readonly jobsService: JobsService) {}

  @Get()
  async listJobs(@Query() q: any) {
    return this.jobsService.listJobs(q);
  }

  @Get(':id')
  async getJob(@Param('id', ParseUUIDPipe) id: string) {
    return this.jobsService.getJob(id);
  }

  // A few applications a minute per address/email: stops form spam.
  @Post(':jobId/applications')
  @UseGuards(RateLimitGuard)
  @RateLimit(5)
  async createApplication(@Param('jobId', ParseUUIDPipe) jobId: string, @Body() body: any) {
    // Only what an applicant fills in; never a status or another job.
    const { id: _id, status: _status, job: _job, jobId: _jobId, ...fields } = body || {};
    return this.jobsService.createApplication(jobId, fields, true);
  }
}
