import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtModule } from '@nestjs/jwt';
import { BiometricCredential } from './biometric-credential.entity';
import { PassportModule } from '@nestjs/passport';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { JwtStrategy } from './jwt.strategy';
import { AuditLogModule } from '../audit-logs/audit-log.module';
import { CompanyModule } from '../companies/company.module';
import { UserModule } from '../users/user.module';
import { ConfigModule, ConfigService } from '@nestjs/config';

import { AccessControlModule } from '../access-control/access-control.module';
import { DesignationModule } from '../designations/designation.module';
import { EmployeeModule } from '../employees/employee.module';
import { ForgotPasswordModule } from './forgot-password/forgot-password.module';

@Module({
  imports: [
    CompanyModule,
    AuditLogModule,
    UserModule,
    ForgotPasswordModule,
    AccessControlModule,
    DesignationModule,
    EmployeeModule,
    TypeOrmModule.forFeature([BiometricCredential]),
    PassportModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      useFactory: async (configService: ConfigService) => ({
        secret: configService.get<string>('JWT_SECRET') || 'super-secret-key-change-in-production',
        signOptions: { expiresIn: configService.get<string>('JWT_EXPIRES_IN') || '365d' },
      }),
      inject: [ConfigService],
    }),
  ],
  providers: [AuthService, JwtStrategy],
  controllers: [AuthController],
  exports: [AuthService],
})
export class AuthModule { }
