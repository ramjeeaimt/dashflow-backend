import { IsNotEmpty, IsString, IsDateString, IsEnum, IsOptional, IsBoolean, IsUUID } from 'class-validator';

export class CreateLeaveDto {
  @IsNotEmpty()
  @IsString()
  employeeId: string;

  @IsNotEmpty()
  @IsDateString()
  startDate: string;

  @IsNotEmpty()
  @IsDateString()
  endDate: string;

  @IsString()
  @IsEnum(['PENDING', 'APPROVED', 'REJECTED', 'pending', 'approved', 'rejected'])
  @IsOptional()
  status?: string;

  @IsString()
  @IsOptional()
  adminComment?: string;

  @IsNotEmpty()
  @IsString()
  reason: string;

  @IsNotEmpty()
  @IsString()
  type: string;

  /** Leave policy type (hr module). `type` keeps the readable name. */
  @IsOptional()
  @IsUUID()
  leaveTypeId?: string;

  /** Half a day; only for a single-day leave. */
  @IsOptional()
  @IsBoolean()
  halfDay?: boolean;
}

export class UpdateLeaveStatusDto {
  @IsNotEmpty()
  @IsEnum(['PENDING', 'APPROVED', 'REJECTED', 'pending', 'approved', 'rejected'])
  status: string;

  @IsString()
  @IsOptional()
  adminComment?: string;

  @IsString()
  @IsOptional()
  reviewedBy?: string;

  @IsString()
  @IsOptional()
  reviewedByName?: string;

  @IsOptional()
  deductDays?: number;
}

