import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { LeavesService } from './leaves.service';
import { LeavesController } from './leaves.controller';
import { Leave } from './leave.entity';
import { Employee } from '../employees/employee.entity';
import { NotificationsModule } from '../notifications/notifications.module';
import { MailModule } from '../mail/mail.module';

import { Attendance } from '../attendance/attendance.entity';
import { LeaveListener } from './listeners/leave.listener';
import { HrModule } from '../hr/hr.module';

@Module({
  imports: [TypeOrmModule.forFeature([Leave, Employee, Attendance]), NotificationsModule, MailModule, HrModule],
  controllers: [LeavesController],
  // The old leaves EmailService (own SMTP, TLS check off) is no longer loaded; mail goes through MailModule.
  providers: [LeavesService, LeaveListener],
  exports: [LeavesService],
})
export class LeavesModule {}
