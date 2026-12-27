import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConnectorToken } from './connector-token.entity';
import { ConnectorPolicy, ConnectorAuditLog } from './connector-extras.entity';
import { ConnectorsService } from './connectors.service';
import { ConnectorsController } from './connectors.controller';
import { McpController } from './mcp.controller';
import { Task } from '../projects/entities/task.entity';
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
      Task,
      Project,
      Employee,
      Attendance,
      Leave,
      Expense,
    ]),
  ],
  controllers: [ConnectorsController, McpController],
  providers: [ConnectorsService],
  exports: [ConnectorsService],
})
export class ConnectorsModule {}
