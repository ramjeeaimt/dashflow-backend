import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtModule } from '@nestjs/jwt';
import { BiometricCredential } from './biometric-credential.entity';
import { PassportModule } from '@nestjs/passport';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { JwtStrategy } from './jwt.strategy';
import { SocketAuthService } from './socket-auth.service';
import { DEFAULT_TOKEN_TTL, jwtSecret } from './token.util';
import { NotificationsModule } from '../notifications/notifications.module';
import { AuditLogModule } from '../audit-logs/audit-log.module';
import { CompanyModule } from '../companies/company.module';
import { UserModule } from '../users/user.module';
import { ConfigModule, ConfigService } from '@nestjs/config';

import { AccessControlModule } from '../access-control/access-control.module';
import { DesignationModule } from '../designations/designation.module';
import { EmployeeModule } from '../employees/employee.module';
import { ForgotPasswordModule } from './forgot-password/forgot-password.module';
import { MailModule } from '../mail/mail.module';

@Module({
  imports: [
    CompanyModule,
    AuditLogModule,
    UserModule,
    ForgotPasswordModule,
    AccessControlModule,
    DesignationModule,
    EmployeeModule,
    NotificationsModule,
    MailModule,
    TypeOrmModule.forFeature([BiometricCredential]),
    PassportModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      useFactory: async (configService: ConfigService) => ({
        secret: jwtSecret(),
        signOptions: { expiresIn: configService.get<string>('JWT_EXPIRES_IN') || DEFAULT_TOKEN_TTL },
      }),
      inject: [ConfigService],
    }),
  ],
  providers: [AuthService, JwtStrategy, SocketAuthService],
  controllers: [AuthController],
  exports: [AuthService],
})
export class AuthModule { }
