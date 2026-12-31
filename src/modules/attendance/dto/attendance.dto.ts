import {
  IsString,
  IsOptional,
  IsDateString,
  IsNumber,
  IsArray,
  IsIn,
} from 'class-validator';
import { OUTING_REASONS } from '../attendance-outing.entity';

export class CheckInDto {
  @IsString()
  employeeId: string;

  @IsString()
  @IsOptional()
  location?: string;

  @IsNumber()
  @IsOptional()
  latitude?: number;

  @IsNumber()
  @IsOptional()
  longitude?: number;

  @IsString()
  @IsOptional()
  notes?: string;
}

export class CheckOutDto {
  @IsString()
  attendanceId: string;

  @IsNumber()
  @IsOptional()
  latitude?: number;

  @IsNumber()
  @IsOptional()
  longitude?: number;

  @IsString()
  @IsOptional()
  notes?: string;
}

export class CreateAttendanceDto {
  @IsString()
  employeeId: string;

  @IsDateString()
  date: string;

  @IsString()
  @IsOptional()
  checkInTime?: string;

  @IsString()
  @IsOptional()
  checkOutTime?: string;

  @IsString()
  @IsOptional()
  @IsIn(['present', 'absent', 'leave', 'half-day', 'early_departure', 'late', 'early_checkin', 'wfh'])
  status?: string;

  @IsNumber()
  @IsOptional()
  workHours?: number;

  @IsString()
  @IsOptional()
  notes?: string;

  @IsString()
  @IsOptional()
  location?: string;
}

export class BulkCheckInDto {
  @IsArray()
  @IsString({ each: true })
  employeeIds: string[];

  @IsString()
  @IsOptional()
  notes?: string;
}

export class StepOutDto {
  @IsString()
  attendanceId: string;

  @IsIn(OUTING_REASONS as unknown as string[])
  reason: string;

  @IsString()
  @IsOptional()
  description?: string;

  @IsNumber()
  @IsOptional()
  latitude?: number;

  @IsNumber()
  @IsOptional()
  longitude?: number;
}

export class StepInDto {
  @IsString()
  attendanceId: string;

  @IsNumber()
  @IsOptional()
  latitude?: number;

  @IsNumber()
  @IsOptional()
  longitude?: number;
}
