import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  Request,
  Res,
} from '@nestjs/common';
import { FinanceService } from './finance.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AbilitiesGuard } from '../access-control/abilities.guard';
import { CheckAbilities } from '../access-control/abilities.decorator';
import { Action } from '../access-control/ability.factory';
import type { Response } from 'express';
import { companyIdOf, isCompanyAdmin, isPlatformAdmin } from '../../common/platform';

/** Company the caller may act in; `null` means a platform admin (any company). */
const actingCompany = (user: any): string | null => (isPlatformAdmin(user) ? null : companyIdOf(user) || '');
import { Attendance } from '../attendance/attendance.entity';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';

import { isPayrollPrivileged } from './payroll-access';

@Controller('finance')
@UseGuards(JwtAuthGuard, AbilitiesGuard)
export class FinanceController {
  constructor(private readonly financeService: FinanceService) { }

  @Post('payroll')
  @CheckAbilities({ action: Action.Create, subject: 'payroll' })

  createPayroll(@Body() data: any, @Request() req: any) {
    // Company comes from the employee, checked against the caller's company
    // (a platform admin may add one for any company).
    return this.financeService.createPayroll(data, actingCompany(req.user));
  }


  @Post('payroll/pay')
  @CheckAbilities({ action: Action.Update, subject: 'payroll' })
  async markAsPaid(@Body() body: { payrollId: string }, @Request() req: any) {
    await this.financeService.assertPayrollInCompany(body?.payrollId, actingCompany(req.user));
    return this.financeService.markPayrollPaid(body.payrollId);
  }

  // FinanceController.ts
  @Get('payroll')
  @CheckAbilities({ action: Action.Read, subject: 'payroll' })
  findAllPayroll(
    @Query('employeeId') employeeId?: string,
    @Query('companyId') companyId?: string,
    @Query('month') month?: number,
    @Query('year') year?: number,
    @Query('page') page?: number,
    @Query('limit') limit?: number,
    @Query('includeExited') includeExited?: string,
    @Request() req?: any
  ) {
    const user = req.user;
    const isSuperAdmin = isPlatformAdmin(user);

    // Only privileged callers may read the whole company's payroll. A plain
    // employee (has `read payroll` but not manage/create/update) is hard-scoped
    // to their OWN records and only finalized (sent/paid) payslips — they can
    // never enumerate the company via companyId. This closes the data-exposure
    // hole where any employee could read every salary.
    const privileged = isPayrollPrivileged(user) || isSuperAdmin;

    if (!privileged) {
      return this.financeService.findAllPayroll(
        user.id,               // resolves to their employee record by userId
        month,
        year,
        undefined,             // ignore any companyId the client supplied
        { page, limit, finalizedOnly: true },
      );
    }

    const finalCompanyId = (!isSuperAdmin && user.company?.id) ? user.company.id : companyId;
    if (!employeeId && !finalCompanyId) {
      employeeId = req.user.employeeId || req.user.id;
    }

    return this.financeService.findAllPayroll(employeeId, month, year, finalCompanyId, {
      page,
      limit,
      includeExited: includeExited === 'true',
    });
  }


  @Post('expenses')
  @CheckAbilities({ action: Action.Create, subject: 'expense' })
  createExpense(@Request() req, @Body() data: any) {
    // Own company only; a platform admin may name one.
    const company = actingCompany(req.user);
    const companyId = company === null ? data?.companyId : company;
    if (!companyId) throw new BadRequestException('companyId is required');
    return this.financeService.createExpense({ ...data, companyId }, req.user.id);
  }

  @Get('expenses')
  @CheckAbilities({ action: Action.Read, subject: 'expense' })
  findAllExpenses(
    @Query('companyId') companyId: string,
    @Query('currency') currency?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('type') type?: string,
    @Query('category') category?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Request() req?: any
  ) {
    const user = req.user;
    const isSuperAdmin = isPlatformAdmin(user);
    const finalCompanyId = (!isSuperAdmin && user.company?.id) ? user.company.id : companyId;
    return this.financeService.findAllExpenses(finalCompanyId, currency, {
      startDate,
      endDate,
      type,
      category,
      search,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Patch('expenses/:id')
  @CheckAbilities({ action: Action.Update, subject: 'expense' })
  async updateExpense(@Param('id') id: string, @Body() data: any, @Request() req: any) {
    await this.financeService.assertExpenseInCompany(id, actingCompany(req.user));
    return this.financeService.updateExpense(id, data);
  }

  @Delete('expenses/:id')
  @CheckAbilities({ action: Action.Delete, subject: 'expense' })
  async deleteExpense(@Param('id') id: string, @Request() req: any) {
    await this.financeService.assertExpenseInCompany(id, actingCompany(req.user));
    return this.financeService.deleteExpense(id);
  }

  @Get('payroll/:id/slip')
  async getPayrollSlip(
    @Param('id') payrollId: string,
    @Request() req: any,
    @Res({ passthrough: false }) res: Response
  ) {
    // A payslip PDF is viewable only by a payroll-privileged user or the
    // employee who owns it (and only once finalized).
    const user = req.user;
    if (!isPayrollPrivileged(user)) {
      const owned = await this.financeService.isPayrollOwnedBy(payrollId, user.id);
      if (!owned) {
        throw new ForbiddenException('You can only view your own payslip.');
      }
    } else {
      await this.financeService.assertPayrollInCompany(payrollId, actingCompany(user));
    }

    const pdfBuffer = await this.financeService.generatePayrollSlip(payrollId);

    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename=payroll_${payrollId}.pdf`,
    });

    return res.end(pdfBuffer); //  use end instead of send
  }

  @Post('generate')
  @CheckAbilities({ action: Action.Create, subject: 'payroll' })
  async generatePayroll(
    @Body() body: { attendanceId: string; month: number; year: number },
    @Request() req: any,
  ) {
    await this.financeService.assertAttendanceInCompany(body?.attendanceId, actingCompany(req.user));
    return this.financeService.generatePayroll(body);
  }

  @Post('bulk-generate')
  @CheckAbilities({ action: Action.Create, subject: 'payroll' })
  bulkGeneratePayroll(
    @Request() req: any,
    @Body() body: { month: number; year: number; companyId?: string; employeeId?: string }
  ) {
    const user = req.user;
    const isSuperAdmin = isPlatformAdmin(user);
    const finalCompanyId = (!isSuperAdmin && user.company?.id) ? user.company.id : body.companyId;

    if (!finalCompanyId) {
      throw new BadRequestException('Company ID is required for bulk generation');
    }
    const month = Number(body?.month);
    const year = Number(body?.year);
    if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(year) || year < 2000) {
      throw new BadRequestException('Choose a valid month and year');
    }

    return this.financeService.generateMonthlyPayroll(month, year, finalCompanyId, body.employeeId);
  }

  @Post('generate-single')
  @CheckAbilities({ action: Action.Create, subject: 'payroll' })
  async generateSingle(@Body() body: { attendanceId: string }, @Request() req: any) {
    await this.financeService.assertAttendanceInCompany(body?.attendanceId, actingCompany(req.user));
    return this.financeService.generatePayrollSingle(body.attendanceId);
  }

  @Put('payroll/:id/custom-html')
  @CheckAbilities({ action: Action.Update, subject: 'payroll' })
  async saveCustomHtml(
    @Param('id') id: string,
    @Body() body: { customPayslipHtml: string; customEmailBodyHtml: string },
    @Request() req: any,
  ) {
    await this.financeService.assertPayrollInCompany(id, actingCompany(req.user));
    return this.financeService.saveCustomHtml(id, body.customPayslipHtml, body.customEmailBodyHtml);
  }

  @Get('summary')
  @CheckAbilities({ action: Action.Read, subject: 'expense' })
  getSummary(
    @Query('companyId') companyId: string,
    @Query('month') month?: number,
    @Query('year') year?: number,
    @Query('currency') currency?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Request() req?: any
  ) {
    const user = req.user;
    const isSuperAdmin = isPlatformAdmin(user);
    const finalCompanyId = (!isSuperAdmin && user.company?.id) ? user.company.id : companyId;
    return this.financeService.getFinancialSummary(finalCompanyId, month, year, currency, startDate, endDate);
  }

  /** Salaries held back (final month after exit, joining security, manual). */
  @Get('salary-holds')
  @CheckAbilities({ action: Action.Update, subject: 'payroll' })
  listSalaryHolds(
    @Query('companyId') companyId: string,
    @Query('state') state: string,
    @Query('employeeId') employeeId: string,
    @Request() req: any,
  ) {
    const isSuperAdmin = isPlatformAdmin(req.user);
    const finalCompanyId = (!isSuperAdmin && req.user?.company?.id) ? req.user.company.id : companyId || req.user?.company?.id;
    if (!finalCompanyId) throw new BadRequestException('companyId is required');
    return this.financeService.listSalaryHolds(finalCompanyId, { state, employeeId });
  }

  /** Pay out a held salary. Before the release date only with force: true. */
  @Post('payroll/:id/release-hold')
  @CheckAbilities({ action: Action.Update, subject: 'payroll' })
  async releaseHold(
    @Param('id') id: string,
    @Body() body: { status?: 'draft' | 'paid'; notes?: string; force?: boolean },
    @Request() req: any,
  ) {
    await this.financeService.assertPayrollInCompany(id, actingCompany(req.user));
    return this.financeService.releaseHold(id, body, req.user);
  }

  @Get('payroll/:id')
  @CheckAbilities({ action: Action.Read, subject: 'payroll' })
  async findOnePayroll(
    @Param('id') id: string,
    @Request() req: any
  ) {
    const user = req.user;
    const payroll = await this.financeService.findPayrollById(id);
    if (!payroll) {
      throw new NotFoundException('Payroll not found');
    }
    const privileged = isPayrollPrivileged(user);
    if (!privileged) {
      const owned = await this.financeService.isPayrollOwnedBy(id, user.id);
      if (!owned) {
        throw new ForbiddenException('You are not authorized to view this payroll.');
      }
    } else {
      await this.financeService.assertPayrollInCompany(id, actingCompany(user));
    }
    return payroll;
  }

  @Patch('payroll/:id')
  @CheckAbilities({ action: Action.Update, subject: 'payroll' })
  async updatePayroll(@Param('id') id: string, @Body() data: any, @Request() req: any) {
    await this.financeService.assertPayrollInCompany(id, actingCompany(req.user));
    return this.financeService.updatePayroll(id, data);
  }

  @Post('payroll/:id/send')
  @CheckAbilities({ action: Action.Update, subject: 'payroll' })
  async finalizeAndSendPayroll(
    @Param('id') id: string,
    @Body() body: { payslipHtml: string; emailBodyHtml: string },
    @Request() req: any,
  ) {
    await this.financeService.assertPayrollInCompany(id, actingCompany(req.user));
    return this.financeService.finalizeAndSendPayroll(id, body.payslipHtml, body.emailBodyHtml);
  }

  /** Email the payslip PDF (website "Send email"). A paid payslip gets a copy; nothing on it changes. */
  @Post('payroll/:id/send-email')
  @CheckAbilities({ action: Action.Update, subject: 'payroll' })
  async sendPayrollEmail(
    @Param('id') id: string,
    @Body() body: { customHtml?: string; notes?: string },
    @Request() req: any,
  ) {
    await this.financeService.assertPayrollInCompany(id, actingCompany(req.user));
    return this.financeService.sendPayrollEmail(id, body?.customHtml, body?.notes);
  }

  /** Move a sent or paid payslip back to draft (admin only, when the company allows it). */
  @Post('payroll/:id/reopen')
  @CheckAbilities({ action: Action.Update, subject: 'payroll' })
  async reopenPayroll(@Param('id') id: string, @Body() body: { reason?: string }, @Request() req: any) {
    if (!isCompanyAdmin(req.user)) {
      throw new ForbiddenException('Only an admin can reopen a payslip.');
    }
    await this.financeService.assertPayrollInCompany(id, actingCompany(req.user));
    return this.financeService.reopenPayroll(id, body?.reason || '', req.user);
  }

  @Delete('payroll/:id')
  @CheckAbilities({ action: Action.Delete, subject: 'payroll' })
  async deletePayroll(@Param('id') id: string, @Request() req: any) {
    await this.financeService.assertPayrollInCompany(id, actingCompany(req.user));
    return this.financeService.deletePayroll(id);
  }
}
