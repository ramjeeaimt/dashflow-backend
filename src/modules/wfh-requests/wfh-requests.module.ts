import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { WFHRequest } from './wfh-request.entity';
import { WFHRequestsService } from './wfh-requests.service';
import { WFHRequestsController } from './wfh-requests.controller';
import { Employee } from '../employees/employee.entity';
import { Leave } from '../leaves/leave.entity';
import { Attendance } from '../attendance/attendance.entity';
import { HrModule } from '../hr/hr.module';
import { NotificationsModule } from '../notifications/notifications.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([WFHRequest, Employee, Leave, Attendance]),
    NotificationsModule,
    HrModule,
  ],
  controllers: [WFHRequestsController],
  providers: [WFHRequestsService],
  exports: [WFHRequestsService],
})
export class WFHRequestsModule {}
