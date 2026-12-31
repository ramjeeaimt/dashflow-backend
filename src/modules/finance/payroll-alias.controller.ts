import {
  Controller,
  Get,
  Param,
  Query,
  UseGuards,
  Request,
  Res,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { FinanceService } from './finance.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AbilitiesGuard } from '../access-control/abilities.guard';
import { CheckAbilities } from '../access-control/abilities.decorator';
import { Action } from '../access-control/ability.factory';
import type { Response } from 'express';
import { companyIdOf, isPlatformAdmin } from '../../common/platform';
import { isPayrollPrivileged } from './payroll-access';

/** Company the caller may act in; `null` means a platform admin (any company). */
const actingCompany = (user: any): string | null => (isPlatformAdmin(user) ? null : companyIdOf(user) || '');

@Controller('payroll')
@UseGuards(JwtAuthGuard, AbilitiesGuard)
export class PayrollAliasController {
  constructor(private readonly financeService: FinanceService) {}

  @Get(':id/slip')
  async getPayrollSlip(
    @Param('id') payrollId: string,
    @Request() req: any,
    @Res({ passthrough: false }) res: Response,
  ) {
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

    return res.end(pdfBuffer);
  }

  @Get(':id')
  @CheckAbilities({ action: Action.Read, subject: 'payroll' })
  async findOnePayroll(@Param('id') id: string, @Request() req: any) {
    const user = req.user;
    const payroll = await this.financeService.findPayrollById(id);
    if (!payroll) {
      throw new NotFoundException('Payroll not found');
    }
    if (!isPayrollPrivileged(user)) {
      const owned = await this.financeService.isPayrollOwnedBy(id, user.id);
      if (!owned) {
        throw new ForbiddenException('You are not authorized to view this payroll.');
      }
    } else {
      await this.financeService.assertPayrollInCompany(id, actingCompany(user));
    }
    return payroll;
  }

  @Get('employee/:employeeId')
  @CheckAbilities({ action: Action.Read, subject: 'payroll' })
  async findByEmployee(
    @Param('employeeId') employeeId: string,
    @Request() req: any,
    @Query('month') month?: number,
    @Query('year') year?: number,
  ) {
    const user = req.user;
    if (!isPayrollPrivileged(user)) {
      // Plain employees: only their own sent or paid payslips.
      return this.financeService.findAllPayroll(user.id, month, year, undefined, { finalizedOnly: true });
    }
    if (!isPlatformAdmin(user)) {
      await this.financeService.assertEmployeeInCompany(employeeId, companyIdOf(user) || '');
    }
    return this.financeService.findAllPayroll(employeeId, month, year);
  }
}
