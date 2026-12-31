import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConnectorToken } from './connector-token.entity';
import { ConnectorPolicy, ConnectorAuditLog } from './connector-extras.entity';
import { ConnectorsService } from './connectors.service';
import { ConnectorsController } from './connectors.controller';
import { McpController } from './mcp.controller';
import { UserModule } from '../users/user.module';
import { ProjectsModule } from '../projects/projects.module';
import { HrModule } from '../hr/hr.module';
import { AccessControlModule } from '../access-control/access-control.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { Project } from '../projects/entities/project.entity';
import { Employee } from '../employees/employee.entity';
import { Attendance } from '../attendance/attendance.entity';
import { Leave } from '../leaves/leave.entity';
import { Expense } from '../finance/entities/expense.entity';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      ConnectorToken,
      ConnectorPolicy,
      ConnectorAuditLog,
      Project,
      Employee,
      Attendance,
      Leave,
      Expense,
    ]),
    UserModule,
    ProjectsModule,
    AccessControlModule,
    HrModule,
    NotificationsModule,
  ],
  controllers: [ConnectorsController, McpController],
  providers: [ConnectorsService],
  exports: [ConnectorsService],
})
export class ConnectorsModule {}
