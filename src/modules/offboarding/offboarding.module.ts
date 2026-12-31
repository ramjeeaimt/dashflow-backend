import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { EmployeeExit } from './employee-exit.entity';
import { Employee } from '../employees/employee.entity';
import { User } from '../users/user.entity';
import { OffboardingService } from './offboarding.service';
import { OffboardingController } from './offboarding.controller';
import { NotificationsModule } from '../notifications/notifications.module';
import { AccessControlModule } from '../access-control/access-control.module';
import { HrModule } from '../hr/hr.module';
import { CompanyAsset, EmployeeOnboarding, PerformanceReview } from '../hr/hr.entities';
import { Leave } from '../leaves/leave.entity';

@Module({
  imports: [
    TypeOrmModule.forFeature([EmployeeExit, Employee, User, CompanyAsset, PerformanceReview, EmployeeOnboarding, Leave]),
    NotificationsModule,
    AccessControlModule,
    HrModule,
  ],
  controllers: [OffboardingController],
  providers: [OffboardingService],
  exports: [OffboardingService],
})
export class OffboardingModule {}
