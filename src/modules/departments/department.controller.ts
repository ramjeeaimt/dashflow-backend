import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  Query,
  UseGuards,
  Request,
  ForbiddenException,
} from '@nestjs/common';
import { DepartmentService } from './department.service';
import { CreateDepartmentDto } from './dto/create-department.dto';
import { UpdateDepartmentDto } from './dto/update-department.dto';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AbilitiesGuard } from '../access-control/abilities.guard';
import { CheckAbilities } from '../access-control/abilities.decorator';
import { Action } from '../access-control/ability.factory';
import { companyIdOf, isPlatformAdmin } from '../../common/platform';

@Controller('departments')
@UseGuards(JwtAuthGuard, AbilitiesGuard)
export class DepartmentController {
  constructor(private readonly departmentService: DepartmentService) {}

  /** The department, if it belongs to the caller's company (platform admins: any). */
  private async own(id: string, user: any) {
    const dept = await this.departmentService.findOne(id);
    if (!isPlatformAdmin(user) && dept.companyId !== companyIdOf(user)) {
      throw new ForbiddenException('This department belongs to another company.');
    }
    return dept;
  }

  /** Name and id of the manager and company only: never the whole user row. */
  private brief(d: any) {
    if (!d) return d;
    const m = d.manager;
    return {
      ...d,
      manager: m ? { id: m.id, firstName: m.firstName, lastName: m.lastName, email: m.email } : null,
      company: d.company ? { id: d.company.id, name: d.company.name } : null,
    };
  }

  // Changing departments is for people who manage employees (HR, admins).
  @Post()
  @CheckAbilities({ action: Action.Update, subject: 'employee' })
  create(@Body() createDepartmentDto: CreateDepartmentDto, @Request() req: any) {
    const own = companyIdOf(req.user);
    const companyId = isPlatformAdmin(req.user) ? createDepartmentDto.companyId || own : own;
    if (!companyId) throw new ForbiddenException('This account is not attached to a company.');
    return this.departmentService.create({ ...createDepartmentDto, companyId });
  }

  @Get()
  async findAll(@Query('companyId') companyId?: string, @Request() req?: any) {
    const user = req?.user;
    // Own company only. The platform team picks one (or sees all with none picked).
    const finalCompanyId = isPlatformAdmin(user) ? companyId || companyIdOf(user) : companyIdOf(user);
    if (!finalCompanyId && !isPlatformAdmin(user)) throw new ForbiddenException('This account is not attached to a company.');
    const rows = await this.departmentService.findAll(finalCompanyId || undefined);
    return rows.map((d) => this.brief(d));
  }

  @Get(':id')
  async findOne(@Param('id') id: string, @Request() req: any) {
    return this.brief(await this.own(id, req.user));
  }

  @Patch(':id')
  @CheckAbilities({ action: Action.Update, subject: 'employee' })
  async update(
    @Param('id') id: string,
    @Body() updateDepartmentDto: UpdateDepartmentDto,
    @Request() req: any,
  ) {
    await this.own(id, req.user);
    const { companyId: _moved, ...rest } = (updateDepartmentDto || {}) as any;
    return this.brief(await this.departmentService.update(id, rest));
  }

  @Delete(':id')
  @CheckAbilities({ action: Action.Update, subject: 'employee' })
  async remove(@Param('id') id: string, @Request() req: any) {
    await this.own(id, req.user);
    return this.departmentService.remove(id);
  }
}
