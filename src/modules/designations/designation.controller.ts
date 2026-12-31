import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Put,
  Delete,
  Query,
  UseGuards,
  Request,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { DesignationService } from './designation.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AbilitiesGuard } from '../access-control/abilities.guard';
import { CheckAbilities } from '../access-control/abilities.decorator';
import { Action } from '../access-control/ability.factory';
import { companyIdOf, isPlatformAdmin } from '../../common/platform';

@Controller('designations')
@UseGuards(JwtAuthGuard, AbilitiesGuard)
export class DesignationController {
  constructor(private readonly designationService: DesignationService) {}

  /** The designation, if it belongs to the caller's company (platform admins: any). */
  private async own(id: string, user: any) {
    const row = await this.designationService.findOne(id);
    if (!row) throw new NotFoundException('Designation not found');
    if (!isPlatformAdmin(user) && row.companyId !== companyIdOf(user)) {
      throw new ForbiddenException('This designation belongs to another company.');
    }
    return row;
  }

  /** Only a name and a description come from the form. */
  private fields(data: any, partial = false): { name?: string; description?: any } {
    const out: { name?: string; description?: any } = {};
    if (data?.name !== undefined || !partial) {
      const name = String(data?.name ?? '').trim();
      if (!name || name.length > 120) throw new BadRequestException('Give the designation a name (up to 120 letters).');
      out.name = name;
    }
    if (data?.description !== undefined) out.description = data.description == null ? null : String(data.description).slice(0, 1000);
    return out;
  }

  @Post()
  @CheckAbilities({ action: Action.Create, subject: 'designation' })
  create(@Body() data: any, @Request() req: any) {
    const own = companyIdOf(req.user);
    const companyId = isPlatformAdmin(req.user) ? data?.companyId || own : own;
    if (!companyId) throw new ForbiddenException('This account is not attached to a company.');
    return this.designationService.create({ ...this.fields(data), companyId });
  }

  @Get()
  @CheckAbilities({ action: Action.Read, subject: 'designation' })
  findAll(@Query('companyId') companyId: string, @Request() req: any) {
    const user = req.user;
    const finalCompanyId = isPlatformAdmin(user) ? companyId || companyIdOf(user) : companyIdOf(user);
    if (!finalCompanyId) throw new BadRequestException('Choose a company.');
    return this.designationService.findAll(finalCompanyId);
  }

  @Get(':id')
  @CheckAbilities({ action: Action.Read, subject: 'designation' })
  findOne(@Param('id') id: string, @Request() req: any) {
    return this.own(id, req.user);
  }

  @Put(':id')
  @CheckAbilities({ action: Action.Update, subject: 'designation' })
  async update(@Param('id') id: string, @Body() data: any, @Request() req: any) {
    await this.own(id, req.user);
    return this.designationService.update(id, this.fields(data, true));
  }

  @Delete(':id')
  @CheckAbilities({ action: Action.Delete, subject: 'designation' })
  async remove(@Param('id') id: string, @Request() req: any) {
    await this.own(id, req.user);
    return this.designationService.remove(id);
  }
}
