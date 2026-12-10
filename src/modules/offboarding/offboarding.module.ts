import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { EmployeeExit } from './employee-exit.entity';
import { Employee } from '../employees/employee.entity';
import { User } from '../users/user.entity';
import { OffboardingService } from './offboarding.service';
import { OffboardingController } from './offboarding.controller';
import { NotificationsModule } from '../notifications/notifications.module';
import { AccessControlModule } from '../access-control/access-control.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([EmployeeExit, Employee, User]),
    NotificationsModule,
    AccessControlModule,
  ],
  controllers: [OffboardingController],
  providers: [OffboardingService],
  exports: [OffboardingService],
})
export class OffboardingModule {}
