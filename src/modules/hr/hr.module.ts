import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Employee } from '../employees/employee.entity';
import { Company } from '../companies/company.entity';
import { Department } from '../departments/department.entity';
import { Designation } from '../designations/designation.entity';
import { Leave } from '../leaves/leave.entity';
import { Attendance } from '../attendance/attendance.entity';
import { Payroll } from '../finance/entities/payroll.entity';
import { Expense } from '../finance/entities/expense.entity';
import { OvertimeRequest } from '../overtime/overtime-request.entity';
import { Application } from '../jobs/entities/application.entity';
import { Job } from '../jobs/entities/job.entity';
import { EmployeeExit } from '../offboarding/employee-exit.entity';
import { NotificationsModule } from '../notifications/notifications.module';
import { AccessControlModule } from '../access-control/access-control.module';
import { EmployeeModule } from '../employees/employee.module';
import { HR_ENTITIES } from './hr.entities';
import { HrContext } from './hr.common';
import { LeavePolicyService } from './leave-policy.service';
import { TeamService } from './team.service';
import { PeopleService } from './people.service';
import { PayrollExtrasService } from './payroll-extras.service';
import { PerformanceService } from './performance.service';
import { RecruitmentService } from './recruitment.service';
import { EngagementService } from './engagement.service';
import { ReportsService } from './reports.service';
import { HrController } from './hr.controller';

/**
 * Standard HRM features: leave policy & balances, manager approvals, shifts,
 * attendance corrections, overtime, statutory payroll, loans, claims,
 * onboarding, employee records, assets, performance, hiring pipeline,
 * announcements, training, surveys, helpdesk and reports.
 *
 * Does not import LeavesModule / FinanceModule / AttendanceModule: those
 * import this module to use LeavePolicyService and PayrollExtrasService.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      ...HR_ENTITIES,
      Employee, Company, Department, Designation, Leave, Attendance,
      Payroll, Expense, OvertimeRequest, Application, Job, EmployeeExit,
    ]),
    NotificationsModule,
    AccessControlModule,
    EmployeeModule,
  ],
  controllers: [HrController],
  providers: [
    HrContext,
    LeavePolicyService,
    TeamService,
    PeopleService,
    PayrollExtrasService,
    PerformanceService,
    RecruitmentService,
    EngagementService,
    ReportsService,
  ],
  exports: [HrContext, LeavePolicyService, PayrollExtrasService],
})
export class HrModule {}
