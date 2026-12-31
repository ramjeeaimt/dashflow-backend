import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CompanyService } from './company.service';
import { CompanyController } from './company.controller';
import { Company } from './company.entity';
import { Employee } from '../employees/employee.entity';
import { NotificationsModule } from '../notifications/notifications.module';
import { UserModule } from '../users/user.module';
import { HrModule } from '../hr/hr.module';

@Module({
  imports: [TypeOrmModule.forFeature([Company, Employee]), NotificationsModule, UserModule, HrModule],
  providers: [CompanyService],
  controllers: [CompanyController],
  exports: [CompanyService],
})
export class CompanyModule {}
