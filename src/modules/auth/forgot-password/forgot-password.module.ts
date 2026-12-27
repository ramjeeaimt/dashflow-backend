import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ForgotPasswordController } from './forgot-password.controller';
import { ForgotPasswordService } from './forgot-password.service';
import { User } from '../../users/user.entity';
import { MailModule } from '../../mail/mail.module';
import { BiometricCredential } from '../biometric-credential.entity';

@Module({
  imports: [
    TypeOrmModule.forFeature([User, BiometricCredential]),
    MailModule,
  ],
  controllers: [ForgotPasswordController],
  providers: [ForgotPasswordService],
})
export class ForgotPasswordModule {}
