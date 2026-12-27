import { IsIn, IsOptional, IsString, MinLength } from 'class-validator';

export class RegisterBiometricDto {
  @IsString()
  @MinLength(8)
  deviceId: string;

  @IsIn(['fingerprint', 'face', 'biometric'])
  biometricType: 'fingerprint' | 'face' | 'biometric';

  @IsIn(['ios', 'android', 'other'])
  platform: 'ios' | 'android' | 'other';
}

export class BiometricLoginDto {
  @IsString()
  credentialId: string;

  @IsString()
  @MinLength(16)
  secret: string;
}

export class RevokeBiometricDto {
  @IsOptional()
  @IsString()
  deviceId?: string;
}
