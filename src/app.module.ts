import { Module, MiddlewareConsumer, NestModule } from '@nestjs/common';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { ScheduledRemindersModule } from './modules/scheduled-reminders/scheduled-reminders.module';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { LoggerMiddleware } from './common/middleware/logger.middleware';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuthModule } from './modules/auth/auth.module';
import { CompanyModule } from './modules/companies/company.module';
import { UserModule } from './modules/users/user.module';
import { DepartmentModule } from './modules/departments/department.module';
import { AccessControlModule } from './modules/access-control/access-control.module';
import { EmployeeModule } from './modules/employees/employee.module';
import { AttendanceModule } from './modules/attendance/attendance.module';
import { Company } from './modules/companies/company.entity';
import { User } from './modules/users/user.entity';
import { Department } from './modules/departments/department.entity';
import { Role } from './modules/access-control/role.entity';
import { Permission } from './modules/access-control/permission.entity';
import { Employee } from './modules/employees/employee.entity';
import { Attendance } from './modules/attendance/attendance.entity';
import { AttendanceOuting } from './modules/attendance/attendance-outing.entity';
import { LeavesModule } from './modules/leaves/leaves.module';
import { Leave } from './modules/leaves/leave.entity';
import { DesignationModule } from './modules/designations/designation.module';
import { Designation } from './modules/designations/designation.entity';
import { WFHRequest } from './modules/wfh-requests/wfh-request.entity';
import { WFHRequestsModule } from './modules/wfh-requests/wfh-requests.module';


import { Project } from './modules/projects/entities/project.entity';
import { Task } from './modules/projects/entities/task.entity';
import { TaskComment } from './modules/projects/entities/task-comment.entity';
import { TaskActivity } from './modules/projects/entities/task-activity.entity';
import { TaskTimeLog } from './modules/projects/entities/task-time-log.entity';
import { Payroll } from './modules/finance/entities/payroll.entity';
import { Expense } from './modules/finance/entities/expense.entity';
import { AuditLog } from './modules/audit-logs/audit-log.entity';
import { TimeEntry } from './modules/time-tracking/time-entry.entity';
import { MailModule } from './modules/mail/mail.module';
import { ProjectsModule } from './modules/projects/projects.module';
import { ProjectChatModule } from './modules/project-chat/project-chat.module';
import { ProjectMessage } from './modules/project-chat/project-message.entity';
import { FinanceModule } from './modules/finance/finance.module';
import { AuditLogModule } from './modules/audit-logs/audit-log.module';
import { TimeTrackingModule } from './modules/time-tracking/time-tracking.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { Notification } from './modules/notifications/entities/notification.entity';
import { FcmToken } from './modules/notifications/entities/fcm-token.entity';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { ClientsModule } from './modules/clients/clients.module';
import { Client } from './modules/clients/client.entity';
import { UploadModule } from './modules/upload/upload.module';
import { CloudinaryModule } from './modules/cloudinary/cloudinary.module';
import { Invoice } from './modules/invoices/invoice.entity';
import { CompaniesModule } from './modules/companyGstDocs/copmanies.Gst.modules'; // file name kept: clients.module imports it too
import { CompanyGst } from './modules/companyGstDocs/company.Gst.entity';
import { JobsModule } from './modules/jobs/jobs.module';
import { HrModule } from './modules/hr/hr.module';
import { HR_ENTITIES } from './modules/hr/hr.entities';
import { OvertimeRequest } from './modules/overtime/overtime-request.entity';
import { Job } from './modules/jobs/entities/job.entity';
import { Application } from './modules/jobs/entities/application.entity';
import { JobMessage } from './modules/jobs/entities/message.entity';
import { EmailTemplate } from './modules/email-templates/email-template.entity';
import { EmailTemplatesModule } from './modules/email-templates/email-templates.module';
import { EmployeeExit } from './modules/offboarding/employee-exit.entity';
import { OffboardingModule } from './modules/offboarding/offboarding.module';
import { CompanyDocument, DocumentAcknowledgement, DocumentBrand, DocumentDelivery } from './modules/documents/document.entities';
import { DocumentsModule } from './modules/documents/documents.module';
import { AssistantModule } from './modules/assistant/assistant.module';
import { AssistantReminder, AssistantUsage } from './modules/assistant/assistant.entities';
import { BiometricCredential } from './modules/auth/biometric-credential.entity';
import { ConnectorToken } from './modules/connectors/connector-token.entity';
import { ConnectorPolicy, ConnectorAuditLog } from './modules/connectors/connector-extras.entity';
import { ChatChannel, ChatChannelMember, ChatMessage } from './modules/team-chat/team-chat.entities';
import { TeamChatModule } from './modules/team-chat/team-chat.module';
import { ConnectorsModule } from './modules/connectors/connectors.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
    }),
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      useFactory: (configService: ConfigService) => {
        const env = configService.get<string>('NODE_ENV') || 'development';
        const isProd = env === 'production';

        // Strict per-environment DB selection:
        //   production  -> DATABASE_URL_PROD   (never the dev DB)
        //   development -> DATABASE_URL_DEV    (never the prod DB)
        // DATABASE_URL is only a shared fallback when the env-specific one is
        // unset. There is deliberately NO cross-fallback between dev and prod so
        // a running environment can never silently connect to the other's data.
        const envSpecificUrl = isProd
          ? configService.get<string>('DATABASE_URL_PROD')
          : configService.get<string>('DATABASE_URL_DEV');
        const dbUrl =
          envSpecificUrl ||
          configService.get<string>('DATABASE_URL');
        // No address in the code: a missing setting must stop the start, not
        // quietly connect somewhere.
        if (!dbUrl) {
          throw new Error(
            `[DB] ${isProd ? 'DATABASE_URL_PROD' : 'DATABASE_URL_DEV'} (or DATABASE_URL) is not set.`,
          );
        }

        const usingFallback = !envSpecificUrl && !!dbUrl;
        console.log(`[DB] NODE_ENV=${env} -> using ${isProd ? 'DATABASE_URL_PROD' : 'DATABASE_URL_DEV'}${usingFallback ? ' (MISSING — fell back to DATABASE_URL)' : ''}`);
        if (dbUrl?.startsWith('postgres')) {
          console.log(`[DB] Host: ${dbUrl.split('@')[1]?.split('/')[0] ?? 'unknown'}`);
        }
        if (usingFallback) {
          console.warn(`[DB] ⚠️  ${isProd ? 'DATABASE_URL_PROD' : 'DATABASE_URL_DEV'} is not set; using DATABASE_URL. Set the ${env}-specific URL for proper separation.`);
        }

        const entities = [
          Company,
          User,
          Department,
          Role,
          Permission,
          Employee,
          Attendance,
          AttendanceOuting,
          Leave,
          Designation,
          Client,
          Project,
          Task,
          TaskComment,
          TaskActivity,
          TaskTimeLog,
          Payroll,
          Expense,
          AuditLog,
          TimeEntry,
          Notification,
          FcmToken,
          Invoice,
          CompanyGst,
          Job,
          Application,
          JobMessage,
          WFHRequest,
          EmailTemplate,
          EmployeeExit,
          CompanyDocument,
          DocumentDelivery,
          DocumentAcknowledgement,
          DocumentBrand,
          AssistantUsage,
          AssistantReminder,
          BiometricCredential,
          OvertimeRequest,
          ProjectMessage,
          ConnectorToken,
          ConnectorPolicy,
          ConnectorAuditLog,
          ChatChannel,
          ChatChannelMember,
          ChatMessage,
          ...HR_ENTITIES,
        ];
        if (dbUrl) {
          // Schema auto-sync can alter or drop columns, so it runs only when
          // DB_SYNCHRONIZE=true is set on purpose, never in production, and
          // never against the production database address. Schema changes
          // go through src/migrations.
          const prodUrl = configService.get<string>('DATABASE_URL_PROD');
          const hostOf = (url?: string) => (url ? url.split('@')[1]?.split('/')[0] || '' : '');
          const pointsAtProd = !!prodUrl && hostOf(prodUrl) !== '' && hostOf(prodUrl) === hostOf(dbUrl);
          const synchronize =
            configService.get<string>('DB_SYNCHRONIZE') === 'true' && env !== 'production' && !pointsAtProd;
          if (configService.get<string>('DB_SYNCHRONIZE') === 'true' && !synchronize) {
            console.warn('[DB] DB_SYNCHRONIZE=true ignored: production, or the production database address.');
          }

          // Certificate check: on with DB_SSL_REJECT_UNAUTHORIZED=true, using
          // the provider's CA from DB_SSL_CA (PEM text, \n for line breaks)
          // when given. Off by default so existing pooler links keep working.
          const ca = (configService.get<string>('DB_SSL_CA') || '').replace(/\\n/g, '\n') || undefined;
          const ssl = {
            rejectUnauthorized: configService.get<string>('DB_SSL_REJECT_UNAUTHORIZED') === 'true',
            ...(ca ? { ca } : {}),
          };
          if (!ssl.rejectUnauthorized) {
            console.warn('[DB] Server certificate not checked. Set DB_SSL_REJECT_UNAUTHORIZED=true (and DB_SSL_CA) to check it.');
          }
          return {
            type: 'postgres',
            url: dbUrl,
            entities,
            synchronize,
            ssl,
            extra: {
              max: 20,
              idleTimeoutMillis: 30000,
              connectionTimeoutMillis: 10000,
              ssl,
            },
            retryAttempts: 10,
            retryDelay: 3000,
          };
        }

        if (env === 'production') {
          throw new Error('No production database URL found. Set DATABASE_URL_PROD (or DATABASE_URL) in the environment.');
        }

        console.log('Using SQLite Database (no DATABASE_URL_DEV / DATABASE_URL set for development)');
        return {
          type: 'sqlite',
          database: 'db.sqlite',
          entities,
          synchronize: true,
        };
      },
      inject: [ConfigService],
    }),
    AuthModule,
    HrModule,
    CompanyModule,
    UserModule,
    DepartmentModule,
    AccessControlModule,
    EmployeeModule,
    AttendanceModule,
    LeavesModule,
    DesignationModule,
    MailModule,
    ProjectsModule,
    ProjectChatModule,
    FinanceModule,
    AuditLogModule,
    TimeTrackingModule,
    NotificationsModule,
    ClientsModule,
    UploadModule,
    CloudinaryModule,
    CompaniesModule,
    DashboardModule,
    JobsModule,
    WFHRequestsModule,
    EmailTemplatesModule,
    OffboardingModule,
    DocumentsModule,
    AssistantModule,
    ConnectorsModule,
    TeamChatModule,
    EventEmitterModule.forRoot(),
    ScheduleModule.forRoot(),
    ScheduledRemindersModule,
  ],

  controllers: [AppController],
  providers: [AppService],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(LoggerMiddleware).forRoutes('*');
  }
}
