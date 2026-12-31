import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { WFHRequestsService } from './wfh-requests.service';
import { CreateWFHRequestDto, UpdateWFHRequestStatusDto } from './dto/wfh-request.dto';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { HrContext } from '../hr/hr.common';
import { isCompanyAdmin } from '../../common/platform';

/** Work-from-home requests follow the same access rules as leave. */
@Controller('wfh-requests')
@UseGuards(JwtAuthGuard)
export class WFHRequestsController {
  constructor(
    private readonly wfhRequestsService: WFHRequestsService,
    private readonly hr: HrContext,
  ) { }

  @Post()
  async create(@Body() createDto: CreateWFHRequestDto, @Request() req: any) {
    createDto.employeeId = (await this.hr.editableEmployee(req.user, createDto.employeeId, 'leave')).id;
    return this.wfhRequestsService.create(createDto);
  }

  @Get()
  async findAll(@Query() query: any, @Request() req: any) {
    const { status, employeeId } = query;
    const scope = await this.hr.recordScope(req.user, 'leave', query.companyId);
    const filters: any = { status, ...scope };
    if (employeeId) {
      // An admin account may have no employee record, so nothing to show yet
      if (employeeId === req.user.id && !(await this.hr.findEmployee(employeeId, scope.companyId))) return [];
      filters.employeeIds = [(await this.hr.viewableEmployee(req.user, employeeId, 'leave')).id];
    }
    const requests = await this.wfhRequestsService.findAll(filters);
    return scope.employeeIds ? requests.map((r) => this.hr.briefRecord(r)) : requests;
  }

  @Get(':id')
  async findOne(@Param('id', ParseUUIDPipe) id: string, @Request() req: any) {
    const request = await this.wfhRequestsService.findOne(id);
    await this.hr.viewableEmployee(req.user, request.employeeId, 'leave');
    const scope = await this.hr.recordScope(req.user, 'leave');
    return scope.employeeIds ? this.hr.briefRecord(request) : request;
  }

  @Patch(':id/status')
  async updateStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() updateDto: UpdateWFHRequestStatusDto,
    @Request() req: any,
  ) {
    if (!this.hr.managesRecords(req.user, 'leave')) {
      throw new ForbiddenException('Only HR or a manager can approve or reject work from home');
    }
    const request = await this.wfhRequestsService.findOne(id);
    await this.hr.editableEmployee(req.user, request.employeeId, 'leave');
    // Nobody approves their own request (company admin / platform team exempt, as for leave)
    if (request.employee?.userId === req.user?.id && !isCompanyAdmin(req.user) && !this.hr.isSuperAdmin(req.user)) {
      throw new ForbiddenException('You cannot approve or reject your own request. Your manager or another HR person must decide it.');
    }
    return this.wfhRequestsService.updateStatus(id, updateDto, req.user?.id);
  }

  @Delete(':id')
  async remove(@Param('id', ParseUUIDPipe) id: string, @Request() req: any) {
    const request = await this.wfhRequestsService.findOne(id);
    await this.hr.editableEmployee(req.user, request.employeeId, 'leave');
    if (!this.hr.managesRecords(req.user, 'leave') && request.status !== 'PENDING') {
      throw new BadRequestException('Only a pending request can be withdrawn');
    }
    return this.wfhRequestsService.delete(id, req.user?.id);
  }
}
