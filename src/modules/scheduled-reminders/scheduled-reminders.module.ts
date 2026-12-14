import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Employee } from '../employees/employee.entity';
import { Task } from '../projects/entities/task.entity';
import { Company } from '../companies/company.entity';
import { NotificationsModule } from '../notifications/notifications.module';
import { ScheduledRemindersService } from './scheduled-reminders.service';
import { TaskAlarmService } from './task-alarm.service';
import { TaskAlarmController } from './task-alarm.controller';

@Module({
  imports: [TypeOrmModule.forFeature([Employee, Task, Company]), NotificationsModule],
  controllers: [TaskAlarmController],
  providers: [ScheduledRemindersService, TaskAlarmService],
  exports: [TaskAlarmService],
})
export class ScheduledRemindersModule {}
