import {
  Controller,
  Get,
  Post,
  Put,
  Body,
  Param,
  Patch,
  Delete,
  UseGuards,
  Request,
  ForbiddenException,
} from '@nestjs/common';
import { CompanyService } from './company.service';
import { CreateCompanyDto } from './dto/create-company.dto';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';

@Controller('system-company')
export class CompanyController {
  constructor(private readonly companyService: CompanyService) { }

  @Post()
  create(@Body() createCompanyDto: CreateCompanyDto) {
    return this.companyService.create(createCompanyDto);
  }

  private isSuperAdmin(user: any) {
    return user?.roles?.some((r) => r.name === 'Super Admin') ||
      ['admin@difmo.com', 'info@difmo.com', 'hello@system.com'].includes(user?.email?.toLowerCase());
  }

  @Get()
  @UseGuards(JwtAuthGuard)
  async findAll(@Request() req: any) {
    if (!this.isSuperAdmin(req.user)) {
      throw new ForbiddenException('Super Admin access required');
    }
    
    return this.companyService.findAll(true);
  }

  // ── Holiday Calendar Endpoints ─────────────────────────────────────
  @Get('id/:id/holidays')
  @UseGuards(JwtAuthGuard)
  getHolidaysById(@Param('id') id: string) {
    return this.companyService.getHolidays(id);
  }

  @Get(':id/holidays')
  @UseGuards(JwtAuthGuard)
  getHolidays(@Param('id') id: string) {
    return this.companyService.getHolidays(id);
  }

  @Post(':id/holidays')
  @UseGuards(JwtAuthGuard)
  addHoliday(@Param('id') id: string, @Body() holidayDto: any) {
    return this.companyService.addHoliday(id, holidayDto);
  }

  @Put(':id/holidays')
  @UseGuards(JwtAuthGuard)
  setHolidays(@Param('id') id: string, @Body() body: { holidays: any[] }) {
    return this.companyService.bulkSaveHolidays(id, body?.holidays || []);
  }

  @Patch(':id/holidays/:holidayId')
  @UseGuards(JwtAuthGuard)
  updateHoliday(
    @Param('id') id: string,
    @Param('holidayId') holidayId: string,
    @Body() holidayDto: any,
  ) {
    return this.companyService.updateHoliday(id, holidayId, holidayDto);
  }

  @Delete(':id/holidays/:holidayId')
  @UseGuards(JwtAuthGuard)
  deleteHoliday(
    @Param('id') id: string,
    @Param('holidayId') holidayId: string,
  ) {
    return this.companyService.deleteHoliday(id, holidayId);
  }

  @Get('me/subscription')
  @UseGuards(JwtAuthGuard)
  mySubscription(@Request() req: any) {
    const companyId = req.user?.company?.id;
    if (!companyId) throw new ForbiddenException('This account is not attached to a company.');
    return this.companyService.getSubscription(companyId);
  }

  @Patch(':id/subscription')
  @UseGuards(JwtAuthGuard)
  updateSubscription(@Param('id') id: string, @Body() body: any, @Request() req: any) {
    if (!this.isSuperAdmin(req.user)) {
      throw new ForbiddenException('Super Admin access required');
    }
    return this.companyService.updateSubscription(id, body || {});
  }

  @Get('id/:id')
  findById(@Param('id') id: string) {
    console.log('Fetching company by ID:', id);
    return this.companyService.findById(id);
  }

  @Get(':email')
  findOne(@Param('email') email: string) {
    return this.companyService.findByEmail(email);
  }

  @Patch(':id')
  @UseGuards(JwtAuthGuard)
  update(@Param('id') id: string, @Body() updateCompanyDto: any) {
    return this.companyService.update(id, updateCompanyDto);
  }

  @Patch(':id/block')
  @UseGuards(JwtAuthGuard)
  async block(@Param('id') id: string, @Request() req: any) {
    const user = req.user;
    const isSuperAdmin = ['admin@difmo.com', 'info@difmo.com', 'hello@system.com'].includes(user.email);
    if (!isSuperAdmin) throw new Error('Forbidden');
    return this.companyService.block(id);
  }

  @Patch(':id/unblock')
  @UseGuards(JwtAuthGuard)
  async unblock(@Param('id') id: string, @Request() req: any) {
    const user = req.user;
    const isSuperAdmin = ['admin@difmo.com', 'info@difmo.com', 'hello@system.com'].includes(user.email);
    if (!isSuperAdmin) throw new Error('Forbidden');
    return this.companyService.unblock(id);
  }

  @Delete(':id')
  @UseGuards(JwtAuthGuard)
  async remove(@Param('id') id: string, @Request() req: any) {
    const user = req.user;
    const isSuperAdmin = ['admin@difmo.com', 'info@difmo.com', 'hello@system.com'].includes(user.email);
    if (!isSuperAdmin) throw new Error('Forbidden');
    return this.companyService.softDelete(id);
  }
}
