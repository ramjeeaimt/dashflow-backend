import { TypeOrmModule } from '@nestjs/typeorm';
import { Project } from '../projects/entities/project.entity';
import { Task } from '../projects/entities/task.entity';
import { Module } from '@nestjs/common';
import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard.service';
import { EmployeeModule } from '../employees/employee.module';
import { AttendanceModule } from '../attendance/attendance.module';
import { ProjectsModule } from '../projects/projects.module';
import { LeavesModule } from '../leaves/leaves.module';
import { AuditLogModule } from '../audit-logs/audit-log.module';
import { HrModule } from '../hr/hr.module';
import { FinanceModule } from '../finance/finance.module';
import { AccessControlModule } from '../access-control/access-control.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([Project, Task]),
    EmployeeModule,
    AttendanceModule,
    ProjectsModule,
    LeavesModule,
    AuditLogModule,
    FinanceModule,
    HrModule,
    AccessControlModule,
  ],
  controllers: [DashboardController],
  providers: [DashboardService],
  exports: [DashboardService],
})
export class DashboardModule {}
