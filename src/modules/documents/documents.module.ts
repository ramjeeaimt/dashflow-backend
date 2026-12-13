import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Employee } from '../employees/employee.entity';
import { Client } from '../clients/client.entity';
import { Company } from '../companies/company.entity';
import { EmployeeExit } from '../offboarding/employee-exit.entity';
import { NotificationsModule } from '../notifications/notifications.module';
import { AccessControlModule } from '../access-control/access-control.module';
import { CompanyDocument, DocumentAcknowledgement, DocumentBrand, DocumentDelivery } from './document.entities';
import { DocumentsService } from './documents.service';
import { DocumentsController, SharedDocumentsController } from './documents.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      CompanyDocument,
      DocumentDelivery,
      DocumentAcknowledgement,
      DocumentBrand,
      Employee,
      Client,
      Company,
      EmployeeExit,
    ]),
    NotificationsModule,
    AccessControlModule,
  ],
  controllers: [DocumentsController, SharedDocumentsController],
  providers: [DocumentsService],
})
export class DocumentsModule {}
