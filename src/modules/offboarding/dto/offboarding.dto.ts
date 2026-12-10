import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { EXIT_TYPES } from '../employee-exit.entity';

/** Employee submits their own resignation. */
export class ResignDto {
  @IsNotEmpty()
  @IsString()
  @MaxLength(2000)
  reason: string;

  @IsOptional()
  @IsDateString()
  requestedLastDay?: string;
}

/** Admin starts an exit for an employee (termination, retirement, …). */
export class InitiateExitDto {
  @IsNotEmpty()
  @IsString()
  employeeId: string;

  @IsIn(EXIT_TYPES as unknown as string[])
  type: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  reason?: string;

  @IsOptional()
  @IsDateString()
  noticeDate?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  noticePeriodDays?: number;

  @IsOptional()
  @IsDateString()
  lastWorkingDay?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  adminNote?: string;
}

export class ApproveExitDto {
  @IsOptional()
  @IsDateString()
  lastWorkingDay?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  noticePeriodDays?: number;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  adminNote?: string;
}

export class DecisionNoteDto {
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  adminNote?: string;
}

export class ChecklistUpdateDto {
  @IsNotEmpty()
  @IsString()
  key: string;

  @IsBoolean()
  done: boolean;
}

export class ExitInterviewDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(5)
  rating?: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  primaryReason?: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  feedback?: string;

  @IsOptional()
  @IsBoolean()
  wouldRejoin?: boolean;

  @IsOptional()
  @IsBoolean()
  wouldRecommend?: boolean;

  @IsOptional()
  @IsDateString()
  conductedOn?: string;
}

export class SettlementDto {
  @IsOptional() @IsNumber() @Min(0) pendingSalary?: number;
  @IsOptional() @IsNumber() @Min(0) leaveEncashment?: number;
  @IsOptional() @IsNumber() @Min(0) bonus?: number;
  @IsOptional() @IsNumber() @Min(0) otherEarnings?: number;
  @IsOptional() @IsNumber() @Min(0) noticeRecovery?: number;
  @IsOptional() @IsNumber() @Min(0) otherDeductions?: number;

  @IsOptional()
  @IsIn(['pending', 'paid'])
  status?: 'pending' | 'paid';

  @IsOptional()
  @IsDateString()
  paidOn?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;
}

/** Admin edits an open exit. Every field optional. */
export class UpdateExitDto {
  @IsOptional()
  @IsIn(EXIT_TYPES as unknown as string[])
  type?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  reason?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(365)
  noticePeriodDays?: number;

  @IsOptional()
  @IsDateString()
  lastWorkingDay?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  adminNote?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => ExitInterviewDto)
  exitInterview?: ExitInterviewDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => SettlementDto)
  settlement?: SettlementDto;
}

export class CompleteExitDto {
  // Complete even though checklist items are still open
  @IsOptional()
  @IsBoolean()
  force?: boolean;

  // Keep the login active after exit (e.g. alumni portal / payslip access)
  @IsOptional()
  @IsBoolean()
  keepLoginActive?: boolean;
}
