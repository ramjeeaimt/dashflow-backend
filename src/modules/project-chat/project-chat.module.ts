import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Project } from '../projects/entities/project.entity';
import { Employee } from '../employees/employee.entity';
import { User } from '../users/user.entity';
import { ProjectsModule } from '../projects/projects.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { AccessControlModule } from '../access-control/access-control.module';
import { CloudinaryModule } from '../cloudinary/cloudinary.module';
import { ProjectMessage } from './project-message.entity';
import { ProjectChatService } from './project-chat.service';
import { ProjectChatController } from './project-chat.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([ProjectMessage, Project, Employee, User]),
    ProjectsModule,
    NotificationsModule,
    AccessControlModule,
    CloudinaryModule,
  ],
  providers: [ProjectChatService],
  controllers: [ProjectChatController],
})
export class ProjectChatModule {}
