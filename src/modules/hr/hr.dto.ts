import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEmail,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const FY = /^\d{4}-\d{2}$/;

export class DecisionDto {
  @IsIn(['approve', 'reject'])
  decision: 'approve' | 'reject';

  @IsOptional() @IsString() @MaxLength(1000)
  note?: string;
}

// ── Leave policy ──────────────────────────────────────────────────────────

export class LeaveTypeDto {
  @IsString() @MinLength(2) @MaxLength(60) name: string;
  @IsString() @Matches(/^[A-Za-z0-9_-]{1,12}$/, { message: 'code: 1-12 letters/digits' }) code: string;
  @IsOptional() @IsString() @MaxLength(20) color?: string;
  @IsNumber() @Min(0) @Max(365) annualQuota: number;
  @IsIn(['yearly', 'monthly']) accrual: string;
  @IsOptional() @IsNumber() @Min(0) @Max(365) carryForwardMax?: number;
  @IsOptional() @IsBoolean() encashable?: boolean;
  @IsOptional() @IsBoolean() paid?: boolean;
  @IsOptional() @IsBoolean() allowNegative?: boolean;
  @IsOptional() @IsBoolean() isCompOff?: boolean;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsInt() sortOrder?: number;
}

export class LeaveAdjustDto {
  @IsUUID() employeeId: string;
  @IsUUID() leaveTypeId: string;
  @IsNumber() @Min(-365) @Max(365) days: number;
  @IsOptional() @IsInt() year?: number;
  @IsString() @MinLength(3) @MaxLength(500) note: string;
}

export class LeaveEncashDto {
  @IsUUID() employeeId: string;
  @IsUUID() leaveTypeId: string;
  @IsNumber() @Min(0.5) @Max(365) days: number;
  @IsOptional() @IsInt() year?: number;
  @IsOptional() @IsNumber() @Min(0) amount?: number;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}

export class CarryForwardDto {
  @IsInt() @Min(2000) @Max(2100) fromYear: number;
}

export class CompOffDto {
  @IsDateString() workDate: string;
  @IsIn([0.5, 1]) days: number;
  @IsString() @MinLength(3) @MaxLength(500) reason: string;
}

export class TeamLeaveDecisionDto extends DecisionDto {}

// ── Attendance ────────────────────────────────────────────────────────────

export class RegularizationDto {
  @IsDateString() date: string;
  @IsOptional() @Matches(TIME, { message: 'checkIn must be HH:mm' }) checkIn?: string;
  @IsOptional() @Matches(TIME, { message: 'checkOut must be HH:mm' }) checkOut?: string;
  @IsString() @MinLength(3) @MaxLength(500) reason: string;
}

export class ShiftDto {
  @IsString() @MinLength(2) @MaxLength(60) name: string;
  @Matches(TIME) startTime: string;
  @Matches(TIME) endTime: string;
  @IsOptional() @IsInt() @Min(0) @Max(240) graceMinutes?: number;
  @IsOptional() @IsInt() @Min(0) @Max(240) breakMinutes?: number;
  @IsOptional() @IsString() @MaxLength(20) color?: string;
  @IsOptional() @IsBoolean() isDefault?: boolean;
}

export class AssignShiftDto {
  @IsArray() @ArrayMaxSize(1000) @IsUUID('all', { each: true }) employeeIds: string[];
}

export class RosterCellDto {
  @IsUUID() employeeId: string;
  @IsDateString() date: string;
  /** shift id, 'off' for a rest day, or null to clear the override */
  @IsOptional() @IsString() shiftId?: string | null;
}

export class RosterUpdateDto {
  @IsArray() @ArrayMaxSize(2000) @ValidateNested({ each: true }) @Type(() => RosterCellDto)
  cells: RosterCellDto[];
}

export class OvertimeDto {
  @IsDateString() date: string;
  @IsNumber() @Min(0.25) @Max(16) hours: number;
  @IsString() @MinLength(3) @MaxLength(500) description: string;
}

// ── People ────────────────────────────────────────────────────────────────

export class EducationDto {
  @IsString() @MaxLength(120) degree: string;
  @IsOptional() @IsString() @MaxLength(160) institution?: string;
  @IsOptional() @IsString() @MaxLength(10) year?: string;
  @IsOptional() @IsString() @MaxLength(20) score?: string;
}

export class ExperienceDto {
  @IsString() @MaxLength(160) company: string;
  @IsOptional() @IsString() @MaxLength(120) role?: string;
  @IsOptional() @IsString() @MaxLength(10) from?: string;
  @IsOptional() @IsString() @MaxLength(10) to?: string;
}

export class PrivateDetailsDto {
  @IsOptional() @IsString() @MaxLength(20) gender?: string;
  @IsOptional() @IsString() @MaxLength(5) bloodGroup?: string;
  @IsOptional() @IsString() @MaxLength(20) maritalStatus?: string;
  @IsOptional() @IsEmail() personalEmail?: string;
  @IsOptional() @IsString() @MaxLength(20) personalPhone?: string;
  @IsOptional() @IsString() @MaxLength(120) fatherName?: string;
  @IsOptional() @IsString() @MaxLength(500) permanentAddress?: string;
  @IsOptional() @Matches(/^([A-Z]{5}\d{4}[A-Z])?$/, { message: 'PAN must look like ABCDE1234F' }) pan?: string;
  @IsOptional() @Matches(/^(\d{12})?$/, { message: 'Aadhaar must be 12 digits' }) aadhaar?: string;
  @IsOptional() @Matches(/^(\d{12})?$/, { message: 'UAN must be 12 digits' }) uan?: string;
  @IsOptional() @IsString() @MaxLength(20) esicNumber?: string;
  @IsOptional() @IsString() @MaxLength(20) passportNumber?: string;
  @IsOptional() @IsString() @MaxLength(120) bankName?: string;
  @IsOptional() @IsString() @MaxLength(120) bankAccountHolder?: string;
  @IsOptional() @Matches(/^(\d{6,20})?$/, { message: 'Account number must be 6-20 digits' }) bankAccountNumber?: string;
  @IsOptional() @Matches(/^([A-Z]{4}0[A-Z0-9]{6})?$/, { message: 'IFSC must look like HDFC0001234' }) bankIfsc?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => EducationDto) education?: EducationDto[];
  @IsOptional() @IsArray() @ArrayMaxSize(30) @ValidateNested({ each: true }) @Type(() => ExperienceDto) experience?: ExperienceDto[];
}

export class EmploymentDto {
  @IsOptional() @IsUUID() reportingManagerId?: string | null;
  @IsOptional() @IsDateString() probationEndDate?: string | null;
  @IsOptional() @IsDateString() confirmationDate?: string | null;
  @IsOptional() @IsIn(['probation', 'confirmed', 'extended']) confirmationStatus?: string;
}

export class CareerEventDto {
  @IsIn(['salary_revision', 'promotion', 'transfer', 'confirmation', 'probation_extension'])
  type: string;
  @IsDateString() effectiveDate: string;
  @IsOptional() @IsNumber() @Min(0) newSalary?: number;
  @IsOptional() @IsUUID() designationId?: string;
  @IsOptional() @IsUUID() departmentId?: string;
  @IsOptional() @IsString() @MaxLength(120) branch?: string;
  @IsOptional() @IsDateString() probationEndDate?: string;
  @IsOptional() @IsString() @MaxLength(1000) note?: string;
}

export class StartOnboardingDto {
  @IsUUID() employeeId: string;
  @IsOptional() @IsDateString() joiningDate?: string;
  @IsOptional() @IsUUID() buddyEmployeeId?: string;
  @IsOptional() @IsString() @MaxLength(1000) notes?: string;
}

export class ChecklistToggleDto {
  @IsString() @MaxLength(60) key: string;
  @IsBoolean() done: boolean;
}

export class ChecklistAddDto {
  @IsString() @MinLength(2) @MaxLength(160) label: string;
  @IsIn(['hr', 'employee', 'it', 'manager']) owner: string;
}

// ── Payroll extras ────────────────────────────────────────────────────────

export class SalaryStructureDto {
  @IsNumber() @Min(0) monthlyGross: number;
  @IsOptional() @IsNumber() @Min(10) @Max(100) basicPercent?: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100) hraPercent?: number;
  @IsOptional() @IsNumber() @Min(0) conveyance?: number;
  @IsOptional() @IsBoolean() pfEnabled?: boolean;
  @IsOptional() @IsBoolean() pfCapped?: boolean;
  @IsOptional() @IsBoolean() esiEnabled?: boolean;
  @IsOptional() @IsBoolean() ptEnabled?: boolean;
  @IsOptional() @IsString() @MaxLength(40) ptState?: string;
  @IsOptional() @IsBoolean() tdsEnabled?: boolean;
  @IsOptional() @IsIn(['new', 'old']) taxRegime?: string;
  @IsOptional() @IsDateString() effectiveFrom?: string;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}

export class DeclarationItemDto {
  @IsIn(['80C', '80D', '80CCD1B', '24B', '80E', '80G', 'OTHER']) section: string;
  @IsString() @MaxLength(120) label: string;
  @IsNumber() @Min(0) amount: number;
  @IsOptional() @IsString() @MaxLength(500) proofUrl?: string;
  @IsOptional() @IsNumber() @Min(0) verifiedAmount?: number;
}

export class DeclarationDto {
  @Matches(FY, { message: 'financialYear must look like 2026-27' }) financialYear: string;
  @IsIn(['new', 'old']) regime: string;
  @IsArray() @ArrayMaxSize(40) @ValidateNested({ each: true }) @Type(() => DeclarationItemDto) items: DeclarationItemDto[];
  @IsOptional() @IsNumber() @Min(0) rentPaidMonthly?: number;
  @IsOptional() @IsBoolean() metroCity?: boolean;
  @IsOptional() @IsBoolean() submit?: boolean;
}

export class VerifyDeclarationDto {
  @IsArray() @ArrayMaxSize(40) @ValidateNested({ each: true }) @Type(() => DeclarationItemDto) items: DeclarationItemDto[];
}

export class LoanRequestDto {
  @IsIn(['loan', 'advance']) type: string;
  @IsNumber() @Min(1) amount: number;
  @IsNumber() @Min(1) monthlyInstallment: number;
  @IsString() @MinLength(3) @MaxLength(500) reason: string;
  @IsOptional() @Matches(MONTH) startMonth?: string;
}

export class LoanCreateDto extends LoanRequestDto {
  @IsUUID() employeeId: string;
}

export class LoanDecisionDto extends DecisionDto {
  @IsOptional() @Matches(MONTH) startMonth?: string;
  @IsOptional() @IsNumber() @Min(1) monthlyInstallment?: number;
}

export class ExpenseClaimDto {
  @IsString() @MinLength(2) @MaxLength(160) title: string;
  @IsIn(['travel', 'food', 'internet', 'equipment', 'client', 'training', 'medical', 'other']) category: string;
  @IsNumber() @Min(1) amount: number;
  @IsDateString() date: string;
  @IsOptional() @IsString() @MaxLength(1000) description?: string;
  @IsOptional() @IsString() @MaxLength(500) attachmentUrl?: string;
}

// ── Assets ────────────────────────────────────────────────────────────────

export class AssetDto {
  @IsString() @MinLength(2) @MaxLength(120) name: string;
  @IsIn(['laptop', 'desktop', 'monitor', 'phone', 'id_card', 'access_card', 'sim', 'furniture', 'vehicle', 'other']) category: string;
  @IsOptional() @IsString() @MaxLength(60) assetTag?: string;
  @IsOptional() @IsString() @MaxLength(80) serialNumber?: string;
  @IsOptional() @IsDateString() purchaseDate?: string;
  @IsOptional() @IsNumber() @Min(0) cost?: number;
  @IsOptional() @IsIn(['available', 'maintenance', 'retired', 'lost']) status?: string;
  @IsOptional() @IsIn(['new', 'good', 'fair', 'damaged']) condition?: string;
  @IsOptional() @IsString() @MaxLength(1000) notes?: string;
}

export class AssetAssignDto {
  @IsUUID() employeeId: string;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}

export class AssetReturnDto {
  @IsIn(['new', 'good', 'fair', 'damaged', 'lost']) condition: string;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}

// ── Performance ───────────────────────────────────────────────────────────

export class CycleDto {
  @IsString() @MinLength(2) @MaxLength(80) name: string;
  @IsDateString() periodStart: string;
  @IsDateString() periodEnd: string;
  @IsOptional() @IsDateString() dueDate?: string;
}

export class GoalDto {
  @IsOptional() @IsUUID() employeeId?: string;
  @IsOptional() @IsUUID() cycleId?: string | null;
  @IsString() @MinLength(2) @MaxLength(200) title: string;
  @IsOptional() @IsString() @MaxLength(2000) description?: string;
  @IsOptional() @IsNumber() @Min(0) @Max(100) weight?: number;
  @IsOptional() @IsInt() @Min(0) @Max(100) progress?: number;
  @IsOptional() @IsIn(['not_started', 'on_track', 'at_risk', 'done']) status?: string;
  @IsOptional() @IsDateString() dueDate?: string;
}

export class SelfReviewDto {
  @IsNumber() @Min(1) @Max(5) rating: number;
  @IsString() @MinLength(3) @MaxLength(5000) comments: string;
}

export class ManagerReviewDto extends SelfReviewDto {
  @IsOptional() @IsNumber() @Min(0) @Max(100) recommendedIncrementPercent?: number;
  /** HR only: rate before the employee's self review is in. */
  @IsOptional() @IsBoolean() skipSelfReview?: boolean;
}

export class FinalizeReviewDto {
  @IsNumber() @Min(1) @Max(5) finalRating: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100) recommendedIncrementPercent?: number;
}

// ── Recruitment ───────────────────────────────────────────────────────────

export class JobDto {
  @IsString() @MinLength(2) @MaxLength(160) title: string;
  @IsOptional() @IsString() @MaxLength(120) department?: string;
  @IsOptional() @IsString() @MaxLength(120) location?: string;
  @IsOptional() @IsIn(['Full-time', 'Part-time', 'Contract', 'Internship']) type?: string;
  @IsOptional() @IsString() @MaxLength(60) experience?: string;
  @IsOptional() @IsString() @MaxLength(10000) description?: string;
  @IsOptional() @IsBoolean() isActive?: boolean;
}

export class CandidateDto {
  @IsUUID() jobId: string;
  @IsString() @MinLength(2) @MaxLength(120) fullName: string;
  @IsEmail() email: string;
  @IsOptional() @IsString() @MaxLength(20) phone?: string;
  @IsOptional() @IsString() @MaxLength(60) experience?: string;
  @IsOptional() @IsString() @MaxLength(120) location?: string;
}

export class CandidateStatusDto {
  @IsIn(['PENDING', 'REVIEWED', 'SHORTLISTED', 'REJECTED', 'CALL DONE', 'INTERVIEW DONE', 'GOOGLE MEET DONE', 'SELECTED'])
  status: string;
}

export class InterviewDto {
  @IsUUID() applicationId: string;
  @IsString() @MaxLength(60) round: string;
  @IsDateString() scheduledAt: string;
  @IsOptional() @IsInt() @Min(10) @Max(480) durationMinutes?: number;
  @IsIn(['video', 'phone', 'in_person']) mode: string;
  @IsOptional() @IsString() @MaxLength(500) location?: string;
  @IsArray() @ArrayMaxSize(10) @IsUUID('all', { each: true }) interviewerIds: string[];
}

export class InterviewStatusDto {
  @IsIn(['scheduled', 'completed', 'cancelled', 'no_show']) status: string;
}

export class FeedbackDto {
  @IsInt() @Min(1) @Max(5) rating: number;
  @IsIn(['strong_yes', 'yes', 'no', 'strong_no']) recommendation: string;
  @IsOptional() @IsString() @MaxLength(3000) strengths?: string;
  @IsOptional() @IsString() @MaxLength(3000) concerns?: string;
}

export class OfferDto {
  @IsUUID() applicationId: string;
  @IsString() @MinLength(2) @MaxLength(120) designation: string;
  @IsOptional() @IsUUID() departmentId?: string;
  @IsNumber() @Min(0) annualCtc: number;
  @IsDateString() joiningDate: string;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
}

export class OfferStatusDto {
  @IsIn(['approved', 'rejected', 'sent', 'accepted', 'declined']) status: string;
}

export class ConvertCandidateDto {
  @IsString() @MinLength(2) @MaxLength(20) employeeCode: string;
  @IsOptional() @IsUUID() designationId?: string;
  @IsOptional() @IsUUID() departmentId?: string;
  @IsOptional() @IsUUID() reportingManagerId?: string;
}

// ── Engagement ────────────────────────────────────────────────────────────

export class AnnouncementDto {
  @IsString() @MinLength(2) @MaxLength(160) title: string;
  @IsString() @MinLength(2) @MaxLength(10000) body: string;
  @IsIn(['general', 'policy', 'event', 'celebration', 'urgent']) category: string;
  @IsOptional() @IsArray() @ArrayMaxSize(100) @IsUUID('all', { each: true }) departmentIds?: string[];
  @IsOptional() @IsBoolean() pinned?: boolean;
  @IsOptional() @IsDateString() expiresOn?: string | null;
  @IsOptional() @IsBoolean() notify?: boolean;
}

export class CourseDto {
  @IsString() @MinLength(2) @MaxLength(160) title: string;
  @IsOptional() @IsString() @MaxLength(5000) description?: string;
  @IsOptional() @IsString() @MaxLength(500) contentUrl?: string;
  @IsOptional() @IsNumber() @Min(0) @Max(1000) durationHours?: number;
  @IsOptional() @IsBoolean() mandatory?: boolean;
  @IsOptional() @IsDateString() dueDate?: string | null;
  @IsOptional() @IsBoolean() active?: boolean;
}

export class EnrollDto {
  /** Empty list with all=true enrols every active employee. */
  @IsOptional() @IsArray() @ArrayMaxSize(1000) @IsUUID('all', { each: true }) employeeIds?: string[];
  @IsOptional() @IsBoolean() all?: boolean;
}

export class EnrollmentProgressDto {
  @IsIn(['in_progress', 'completed']) status: string;
  @IsOptional() @IsString() @MaxLength(2000) feedback?: string;
}

export class SurveyQuestionDto {
  @IsString() @MaxLength(40) id: string;
  @IsIn(['enps', 'rating', 'text', 'choice']) type: string;
  @IsString() @MinLength(2) @MaxLength(300) text: string;
  @IsOptional() @IsArray() @ArrayMaxSize(10) @IsString({ each: true }) options?: string[];
}

export class SurveyDto {
  @IsString() @MinLength(2) @MaxLength(160) title: string;
  @IsOptional() @IsString() @MaxLength(2000) description?: string;
  @IsArray() @ArrayMaxSize(30) @ValidateNested({ each: true }) @Type(() => SurveyQuestionDto) questions: SurveyQuestionDto[];
  @IsOptional() @IsBoolean() anonymous?: boolean;
  @IsOptional() @IsDateString() closesOn?: string | null;
}

export class SurveyStatusDto {
  @IsIn(['open', 'closed']) status: string;
}

export class SurveyAnswerDto {
  @IsObject() answers: Record<string, any>;
}

export class TicketDto {
  @IsIn(['payroll', 'leave', 'attendance', 'it', 'documents', 'other']) category: string;
  @IsString() @MinLength(3) @MaxLength(160) subject: string;
  @IsString() @MinLength(3) @MaxLength(5000) description: string;
  @IsOptional() @IsIn(['low', 'normal', 'high']) priority?: string;
}

export class TicketCommentDto {
  @IsString() @MinLength(1) @MaxLength(3000) text: string;
}

export class TicketUpdateDto {
  @IsOptional() @IsIn(['open', 'in_progress', 'resolved', 'closed']) status?: string;
  @IsOptional() @IsString() @MaxLength(120) assigneeName?: string;
  @IsOptional() @IsIn(['low', 'normal', 'high']) priority?: string;
}

export class SettingsDto {
  @IsObject() settings: Record<string, any>;
}

// ── Promotions ────────────────────────────────────────────────────────────

export class PromotionRequestDto {
  @IsUUID() employeeId: string;
  @IsOptional()
  @Transform(({ value }) => (value === null || value === undefined || value === '' ? undefined : String(value).replace(/[,\s]/g, '')))
  @Matches(/^\d+(\.\d{1,2})?$/, { message: 'Revised salary must be a number' })
  revisedSalary?: string;
  @IsOptional() @IsUUID() newDesignationId?: string;
  @IsOptional() @IsDateString() effectiveDate?: string;
}
