import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Payroll } from './entities/payroll.entity';
import { Expense } from './entities/expense.entity';
import { FinanceService } from './finance.service';
import { FinanceController } from './finance.controller';
import { PayrollAliasController } from './payroll-alias.controller';
import { Company } from '../companies/company.entity';
import { Employee } from '../employees/employee.entity';

import { AccessControlModule } from '../access-control/access-control.module';
import { Attendance } from '../attendance/attendance.entity';
import { NotificationsModule } from '../notifications/notifications.module';

import { User } from '../users/user.entity';
import { Leave } from '../leaves/leave.entity';
import { EmployeeExit } from '../offboarding/employee-exit.entity';
import { HrModule } from '../hr/hr.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([Payroll, Expense, Attendance, Company, Employee, User, Leave, EmployeeExit]),
    AccessControlModule,
    NotificationsModule,
    HrModule,
  ],
  providers: [FinanceService],
  controllers: [FinanceController, PayrollAliasController],
  exports: [FinanceService],
})
export class FinanceModule { }
