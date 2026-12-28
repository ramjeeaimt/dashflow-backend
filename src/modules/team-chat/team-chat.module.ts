import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ChatChannel, ChatChannelMember, ChatMessage } from './team-chat.entities';
import { TeamChatService } from './team-chat.service';
import { TeamChatController } from './team-chat.controller';
import { User } from '../users/user.entity';
import { Employee } from '../employees/employee.entity';
import { NotificationsModule } from '../notifications/notifications.module';
import { CloudinaryModule } from '../cloudinary/cloudinary.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([ChatChannel, ChatChannelMember, ChatMessage, Employee, User]),
    NotificationsModule,
    CloudinaryModule,
  ],
  controllers: [TeamChatController],
  providers: [TeamChatService],
  exports: [TeamChatService],
})
export class TeamChatModule {}
