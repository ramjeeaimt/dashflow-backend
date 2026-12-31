import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Employee } from './employee.entity';
import { Company } from '../companies/company.entity';
import { User } from '../users/user.entity';
import { HrSettings } from '../hr/hr.entities';
import { EmployeeService } from './employee.service';
import { EmployeeController } from './employee.controller';
import { EmployeeListener } from './listeners/employee.listener';

import { UserModule } from '../users/user.module';
import { AccessControlModule } from '../access-control/access-control.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { MailModule } from '../mail/mail.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([Employee, Company, HrSettings, User]),
    UserModule,
    AccessControlModule,
    NotificationsModule,
    MailModule,
  ],
  controllers: [EmployeeController],
  providers: [EmployeeService, EmployeeListener],
  exports: [EmployeeService],
})
export class EmployeeModule {}
