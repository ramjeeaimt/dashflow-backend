import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Employee } from '../employees/employee.entity';
import { Task } from '../projects/entities/task.entity';
import { Company } from '../companies/company.entity';
import { NotificationsModule } from '../notifications/notifications.module';
import { ScheduledRemindersService } from './scheduled-reminders.service';

@Module({
  imports: [TypeOrmModule.forFeature([Employee, Task, Company]), NotificationsModule],
  providers: [ScheduledRemindersService],
})
export class ScheduledRemindersModule {}
