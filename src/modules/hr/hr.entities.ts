import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';
import { Employee } from '../employees/employee.entity';

/**
 * Standard-HRM tables added 2026-12-10. Every row carries companyId so all
 * reads can be scoped to the caller's company. Money and day counts use
 * `float` (like the payroll table) so Postgres returns numbers, not strings.
 */

abstract class Stamped {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ type: 'uuid', nullable: true })
  companyId: string;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

abstract class EmployeeOwned extends Stamped {
  @ManyToOne(() => Employee, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'employeeId' })
  employee: Employee;

  @Index()
  @Column({ type: 'uuid' })
  employeeId: string;
}

/** Who decided a request, and when. */
abstract class Reviewed extends EmployeeOwned {
  @Column({ default: 'pending' })
  status: string;

  @Column({ type: 'uuid', nullable: true })
  reviewedById: string | null;

  @Column({ type: 'varchar', nullable: true })
  reviewedByName: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  reviewedAt: Date | null;

  @Column({ type: 'text', nullable: true })
  reviewNote: string | null;
}

// ── Company HR settings ───────────────────────────────────────────────────

@Entity('hr_settings')
export class HrSettings {
  @PrimaryColumn('uuid')
  companyId: string;

  @Column({ type: 'jsonb', default: {} })
  settings: Record<string, any>;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

// ── Leave policy ──────────────────────────────────────────────────────────

@Entity('leave_types')
@Unique(['companyId', 'code'])
export class LeaveType extends Stamped {
  @Column()
  name: string;

  @Column()
  code: string;

  @Column({ default: '#6366f1' })
  color: string;

  /** Days granted per calendar year. */
  @Column({ type: 'float', default: 0 })
  annualQuota: number;

  /** yearly: whole quota on 1 Jan (pro-rated for joiners); monthly: quota/12 each month. */
  @Column({ default: 'yearly' })
  accrual: string;

  /** Unused days moved into next year, at most this many. */
  @Column({ type: 'float', default: 0 })
  carryForwardMax: number;

  @Column({ default: false })
  encashable: boolean;

  @Column({ default: true })
  paid: boolean;

  /** Let employees apply beyond their balance (the extra becomes unpaid). */
  @Column({ default: false })
  allowNegative: boolean;

  /** Comp-off credits land in this type. */
  @Column({ default: false })
  isCompOff: boolean;

  @Column({ default: true })
  active: boolean;

  @Column({ type: 'int', default: 0 })
  sortOrder: number;
}

/** Every manual change to a balance: carry-forward, comp-off credit, encashment, correction. */
@Entity('leave_ledger')
export class LeaveLedgerEntry extends EmployeeOwned {
  @Column({ type: 'uuid' })
  leaveTypeId: string;

  @Column({ type: 'int' })
  year: number;

  /** carry_forward | adjustment | comp_off | encashment */
  @Column()
  kind: string;

  /** Positive adds to the balance, negative takes away. */
  @Column({ type: 'float' })
  days: number;

  @Column({ type: 'float', nullable: true })
  amount: number | null;

  @Column({ type: 'text', nullable: true })
  note: string | null;

  @Column({ type: 'uuid', nullable: true })
  createdById: string | null;

  @Column({ type: 'uuid', nullable: true })
  sourceId: string | null;
}

@Entity('comp_off_requests')
export class CompOffRequest extends Reviewed {
  @Column({ type: 'date' })
  workDate: string;

  @Column({ type: 'float', default: 1 })
  days: number;

  @Column({ type: 'text' })
  reason: string;
}

// ── Attendance ────────────────────────────────────────────────────────────

@Entity('attendance_regularizations')
export class AttendanceRegularization extends Reviewed {
  @Column({ type: 'date' })
  date: string;

  @Column({ type: 'varchar', length: 5, nullable: true })
  checkIn: string | null;

  @Column({ type: 'varchar', length: 5, nullable: true })
  checkOut: string | null;

  @Column({ type: 'text' })
  reason: string;

  /** What the attendance looked like when the request was made. */
  @Column({ type: 'jsonb', nullable: true })
  previous: Record<string, any> | null;
}

@Entity('shifts')
export class Shift extends Stamped {
  @Column()
  name: string;

  @Column({ type: 'varchar', length: 5 })
  startTime: string;

  @Column({ type: 'varchar', length: 5 })
  endTime: string;

  @Column({ type: 'int', default: 15 })
  graceMinutes: number;

  @Column({ type: 'int', default: 60 })
  breakMinutes: number;

  @Column({ default: '#0ea5e9' })
  color: string;

  @Column({ default: false })
  isDefault: boolean;
}

/** One day's shift for one employee, overriding their regular shift. */
@Entity('shift_roster')
@Unique(['employeeId', 'date'])
export class ShiftRosterEntry extends EmployeeOwned {
  @Column({ type: 'date' })
  date: string;

  /** Null means a weekly off / rest day. */
  @Column({ type: 'uuid', nullable: true })
  shiftId: string | null;
}

// ── People data ───────────────────────────────────────────────────────────

/**
 * Sensitive employee data kept out of the employees table, which many screens
 * list. Only the employee and HR admins can read it.
 */
@Entity('employee_private_details')
export class EmployeePrivateDetails {
  @PrimaryColumn('uuid')
  employeeId: string;

  @ManyToOne(() => Employee, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'employeeId' })
  employee: Employee;

  @Column({ type: 'uuid', nullable: true })
  companyId: string;

  @Column({ type: 'varchar', nullable: true }) gender: string | null;
  @Column({ type: 'varchar', nullable: true }) bloodGroup: string | null;
  @Column({ type: 'varchar', nullable: true }) maritalStatus: string | null;
  @Column({ type: 'varchar', nullable: true }) personalEmail: string | null;
  @Column({ type: 'varchar', nullable: true }) personalPhone: string | null;
  @Column({ type: 'varchar', nullable: true }) fatherName: string | null;
  @Column({ type: 'text', nullable: true }) permanentAddress: string | null;

  @Column({ type: 'varchar', nullable: true }) pan: string | null;
  @Column({ type: 'varchar', nullable: true }) aadhaar: string | null;
  @Column({ type: 'varchar', nullable: true }) uan: string | null;
  @Column({ type: 'varchar', nullable: true }) esicNumber: string | null;
  @Column({ type: 'varchar', nullable: true }) passportNumber: string | null;

  @Column({ type: 'varchar', nullable: true }) bankName: string | null;
  @Column({ type: 'varchar', nullable: true }) bankAccountHolder: string | null;
  @Column({ type: 'varchar', nullable: true }) bankAccountNumber: string | null;
  @Column({ type: 'varchar', nullable: true }) bankIfsc: string | null;

  @Column({ type: 'jsonb', default: [] }) education: any[];
  @Column({ type: 'jsonb', default: [] }) experience: any[];

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

/** Salary revisions, promotions, transfers, confirmations. */
@Entity('employee_history')
export class EmployeeHistory extends EmployeeOwned {
  /** salary_revision | promotion | transfer | confirmation | probation_extension | manager_change */
  @Column()
  type: string;

  @Column({ type: 'date' })
  effectiveDate: string;

  @Column({ type: 'jsonb', default: {} })
  before: Record<string, any>;

  @Column({ type: 'jsonb', default: {} })
  after: Record<string, any>;

  @Column({ type: 'text', nullable: true })
  note: string | null;

  @Column({ type: 'varchar', nullable: true })
  createdByName: string | null;
}

@Entity('employee_onboardings')
export class EmployeeOnboarding extends EmployeeOwned {
  /** pending | in_progress | completed | cancelled */
  @Column({ default: 'pending' })
  status: string;

  @Column({ type: 'date', nullable: true })
  joiningDate: string | null;

  @Column({ type: 'uuid', nullable: true })
  buddyEmployeeId: string | null;

  /** [{ key, label, owner: 'hr'|'employee'|'it'|'manager', done, doneAt, doneByName }] */
  @Column({ type: 'jsonb', default: [] })
  checklist: any[];

  @Column({ type: 'text', nullable: true })
  notes: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  completedAt: Date | null;
}

// ── Payroll extras ────────────────────────────────────────────────────────

@Entity('salary_structures')
export class SalaryStructure extends EmployeeOwned {
  /** Monthly gross pay; kept in step with employee.salary. */
  @Column({ type: 'float' })
  monthlyGross: number;

  /** Basic as a % of gross. */
  @Column({ type: 'float', default: 50 })
  basicPercent: number;

  /** HRA as a % of basic. */
  @Column({ type: 'float', default: 40 })
  hraPercent: number;

  /** Fixed monthly conveyance / other named allowances. */
  @Column({ type: 'float', default: 0 })
  conveyance: number;

  @Column({ default: true })
  pfEnabled: boolean;

  /** Restrict PF to the wage ceiling (₹15,000 basic). */
  @Column({ default: true })
  pfCapped: boolean;

  @Column({ default: true })
  esiEnabled: boolean;

  @Column({ default: true })
  ptEnabled: boolean;

  @Column({ type: 'varchar', nullable: true })
  ptState: string | null;

  @Column({ default: true })
  tdsEnabled: boolean;

  /** new | old */
  @Column({ default: 'new' })
  taxRegime: string;

  @Column({ type: 'date', nullable: true })
  effectiveFrom: string | null;
}

@Entity('investment_declarations')
@Unique(['employeeId', 'financialYear'])
export class InvestmentDeclaration extends EmployeeOwned {
  /** e.g. 2026-27 */
  @Column()
  financialYear: string;

  @Column({ default: 'new' })
  regime: string;

  /** [{ section: '80C', label, amount, proofUrl, verifiedAmount }] */
  @Column({ type: 'jsonb', default: [] })
  items: any[];

  @Column({ type: 'float', default: 0 })
  rentPaidMonthly: number;

  @Column({ default: false })
  metroCity: boolean;

  /** draft | submitted | verified */
  @Column({ default: 'draft' })
  status: string;

  @Column({ type: 'varchar', nullable: true })
  verifiedByName: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  verifiedAt: Date | null;
}

@Entity('employee_loans')
export class EmployeeLoan extends Reviewed {
  /** loan | advance */
  @Column({ default: 'loan' })
  type: string;

  @Column({ type: 'float' })
  amount: number;

  @Column({ type: 'float' })
  monthlyInstallment: number;

  /** First payroll month that recovers it (YYYY-MM). */
  @Column({ type: 'varchar', length: 7, nullable: true })
  startMonth: string | null;

  @Column({ type: 'text' })
  reason: string;

  @Column({ type: 'float', default: 0 })
  recovered: number;
  // status: pending | active | closed | rejected
}

@Entity('loan_recoveries')
export class LoanRecovery extends Stamped {
  @Index()
  @Column({ type: 'uuid' })
  loanId: string;

  @Index()
  @Column({ type: 'uuid' })
  payrollId: string;

  @Column({ type: 'uuid' })
  employeeId: string;

  @Column({ type: 'int' })
  month: number;

  @Column({ type: 'int' })
  year: number;

  @Column({ type: 'float' })
  amount: number;
}

// ── Assets ────────────────────────────────────────────────────────────────

@Entity('company_assets')
export class CompanyAsset extends Stamped {
  @Column()
  name: string;

  @Column({ default: 'laptop' })
  category: string;

  @Column({ type: 'varchar', nullable: true })
  assetTag: string | null;

  @Column({ type: 'varchar', nullable: true })
  serialNumber: string | null;

  @Column({ type: 'date', nullable: true })
  purchaseDate: string | null;

  @Column({ type: 'float', nullable: true })
  cost: number | null;

  /** available | assigned | maintenance | retired | lost */
  @Column({ default: 'available' })
  status: string;

  @Column({ default: 'good' })
  condition: string;

  @Index()
  @Column({ type: 'uuid', nullable: true })
  assignedEmployeeId: string | null;

  @ManyToOne(() => Employee, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'assignedEmployeeId' })
  assignedEmployee: Employee | null;

  @Column({ type: 'timestamptz', nullable: true })
  assignedAt: Date | null;

  @Column({ type: 'text', nullable: true })
  notes: string | null;
}

@Entity('asset_assignments')
export class AssetAssignment extends EmployeeOwned {
  @Index()
  @Column({ type: 'uuid' })
  assetId: string;

  @Column({ type: 'timestamptz' })
  assignedAt: Date;

  @Column({ type: 'timestamptz', nullable: true })
  returnedAt: Date | null;

  @Column({ type: 'varchar', nullable: true })
  returnCondition: string | null;

  @Column({ type: 'text', nullable: true })
  note: string | null;
}

// ── Performance ───────────────────────────────────────────────────────────

@Entity('performance_cycles')
export class PerformanceCycle extends Stamped {
  @Column()
  name: string;

  @Column({ type: 'date' })
  periodStart: string;

  @Column({ type: 'date' })
  periodEnd: string;

  @Column({ type: 'date', nullable: true })
  dueDate: string | null;

  /** draft | active | closed */
  @Column({ default: 'draft' })
  status: string;
}

@Entity('performance_goals')
export class PerformanceGoal extends EmployeeOwned {
  @Column({ type: 'uuid', nullable: true })
  cycleId: string | null;

  @Column()
  title: string;

  @Column({ type: 'text', nullable: true })
  description: string | null;

  @Column({ type: 'float', default: 0 })
  weight: number;

  @Column({ type: 'int', default: 0 })
  progress: number;

  /** not_started | on_track | at_risk | done */
  @Column({ default: 'not_started' })
  status: string;

  @Column({ type: 'date', nullable: true })
  dueDate: string | null;
}

@Entity('performance_reviews')
@Unique(['cycleId', 'employeeId'])
export class PerformanceReview extends EmployeeOwned {
  @Index()
  @Column({ type: 'uuid' })
  cycleId: string;

  @Column({ type: 'uuid', nullable: true })
  reviewerEmployeeId: string | null;

  /** self_review | manager_review | completed */
  @Column({ default: 'self_review' })
  status: string;

  @Column({ type: 'float', nullable: true }) selfRating: number | null;
  @Column({ type: 'text', nullable: true }) selfComments: string | null;
  @Column({ type: 'float', nullable: true }) managerRating: number | null;
  @Column({ type: 'text', nullable: true }) managerComments: string | null;
  @Column({ type: 'float', nullable: true }) finalRating: number | null;
  @Column({ type: 'float', nullable: true }) recommendedIncrementPercent: number | null;
  @Column({ type: 'timestamptz', nullable: true }) selfSubmittedAt: Date | null;
  @Column({ type: 'timestamptz', nullable: true }) managerSubmittedAt: Date | null;
}

// ── Recruitment ───────────────────────────────────────────────────────────

@Entity('interviews')
export class Interview extends Stamped {
  @Index()
  @Column({ type: 'uuid' })
  applicationId: string;

  @Column({ default: 'Round 1' })
  round: string;

  @Column({ type: 'timestamptz' })
  scheduledAt: Date;

  @Column({ type: 'int', default: 45 })
  durationMinutes: number;

  /** video | phone | in_person */
  @Column({ default: 'video' })
  mode: string;

  @Column({ type: 'varchar', nullable: true })
  location: string | null;

  /** Employee ids of the panel. */
  @Column({ type: 'jsonb', default: [] })
  interviewerIds: string[];

  /** scheduled | completed | cancelled | no_show */
  @Column({ default: 'scheduled' })
  status: string;
}

@Entity('interview_feedback')
@Unique(['interviewId', 'interviewerEmployeeId'])
export class InterviewFeedback extends Stamped {
  @Index()
  @Column({ type: 'uuid' })
  interviewId: string;

  @Column({ type: 'uuid' })
  applicationId: string;

  @Column({ type: 'uuid' })
  interviewerEmployeeId: string;

  @Column({ type: 'varchar', nullable: true })
  interviewerName: string | null;

  @Column({ type: 'int' })
  rating: number;

  /** strong_yes | yes | no | strong_no */
  @Column()
  recommendation: string;

  @Column({ type: 'text', nullable: true }) strengths: string | null;
  @Column({ type: 'text', nullable: true }) concerns: string | null;
}

@Entity('job_offers')
export class JobOffer extends Stamped {
  @Index()
  @Column({ type: 'uuid' })
  applicationId: string;

  @Column()
  designation: string;

  @Column({ type: 'uuid', nullable: true })
  departmentId: string | null;

  @Column({ type: 'float' })
  annualCtc: number;

  @Column({ type: 'date' })
  joiningDate: string;

  @Column({ type: 'text', nullable: true })
  notes: string | null;

  /** pending_approval | approved | rejected | sent | accepted | declined */
  @Column({ default: 'pending_approval' })
  status: string;

  @Column({ type: 'varchar', nullable: true }) createdByName: string | null;
  /** Who drafted the offer: they may not approve it themselves. */
  @Column({ type: 'uuid', nullable: true }) createdById: string | null;
  @Column({ type: 'varchar', nullable: true }) approvedByName: string | null;
  @Column({ type: 'timestamptz', nullable: true }) approvedAt: Date | null;

  /** Set once the candidate has been made an employee. */
  @Column({ type: 'uuid', nullable: true })
  employeeId: string | null;
}

// ── Engagement ────────────────────────────────────────────────────────────

@Entity('announcements')
export class Announcement extends Stamped {
  @Column()
  title: string;

  @Column({ type: 'text' })
  body: string;

  /** general | policy | event | celebration | urgent */
  @Column({ default: 'general' })
  category: string;

  /** Empty = everyone. */
  @Column({ type: 'jsonb', default: [] })
  departmentIds: string[];

  @Column({ default: false })
  pinned: boolean;

  @Column({ type: 'date', nullable: true })
  expiresOn: string | null;

  @Column({ type: 'varchar', nullable: true })
  createdByName: string | null;
}

@Entity('training_courses')
export class TrainingCourse extends Stamped {
  @Column()
  title: string;

  @Column({ type: 'text', nullable: true })
  description: string | null;

  @Column({ type: 'varchar', nullable: true })
  contentUrl: string | null;

  @Column({ type: 'float', default: 1 })
  durationHours: number;

  @Column({ default: false })
  mandatory: boolean;

  @Column({ type: 'date', nullable: true })
  dueDate: string | null;

  @Column({ default: true })
  active: boolean;
}

@Entity('training_enrollments')
@Unique(['courseId', 'employeeId'])
export class TrainingEnrollment extends EmployeeOwned {
  @Index()
  @Column({ type: 'uuid' })
  courseId: string;

  /** assigned | in_progress | completed */
  @Column({ default: 'assigned' })
  status: string;

  @Column({ type: 'timestamptz', nullable: true })
  completedAt: Date | null;

  @Column({ type: 'text', nullable: true })
  feedback: string | null;
}

@Entity('surveys')
export class Survey extends Stamped {
  @Column()
  title: string;

  @Column({ type: 'text', nullable: true })
  description: string | null;

  /** [{ id, type: 'enps'|'rating'|'text'|'choice', text, options? }] */
  @Column({ type: 'jsonb', default: [] })
  questions: any[];

  @Column({ default: true })
  anonymous: boolean;

  /** draft | open | closed */
  @Column({ default: 'draft' })
  status: string;

  @Column({ type: 'date', nullable: true })
  closesOn: string | null;
}

@Entity('survey_responses')
@Unique(['surveyId', 'respondentKey'])
export class SurveyResponse extends Stamped {
  @Index()
  @Column({ type: 'uuid' })
  surveyId: string;

  /** Hash of the user id: blocks repeat answers without storing who answered. */
  @Column()
  respondentKey: string;

  /** Only filled when the survey is not anonymous. */
  @Column({ type: 'uuid', nullable: true })
  employeeId: string | null;

  @Column({ type: 'jsonb', default: {} })
  answers: Record<string, any>;
}

@Entity('helpdesk_tickets')
export class HelpdeskTicket extends EmployeeOwned {
  /** payroll | leave | attendance | it | documents | other */
  @Column({ default: 'other' })
  category: string;

  @Column()
  subject: string;

  @Column({ type: 'text' })
  description: string;

  /** low | normal | high */
  @Column({ default: 'normal' })
  priority: string;

  /** open | in_progress | resolved | closed */
  @Column({ default: 'open' })
  status: string;

  @Column({ type: 'varchar', nullable: true })
  assigneeName: string | null;

  /** [{ authorName, fromHr, text, at }] */
  @Column({ type: 'jsonb', default: [] })
  comments: any[];

  @Column({ type: 'timestamptz', nullable: true })
  resolvedAt: Date | null;
}

@Entity('promotion_requests')
@Index(['companyId', 'status'])
export class PromotionRequest {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column('uuid')
  @Index()
  companyId: string;

  @Column('uuid')
  @Index()
  employeeId: string;

  @Column({ type: 'varchar', length: 200 })
  employeeName: string;

  @Column({ type: 'varchar', length: 200, nullable: true })
  employeeEmail: string | null;

  @Column('uuid', { nullable: true })
  requestedByUserId: string | null;

  @Column({ type: 'varchar', length: 200 })
  requestedByName: string;

  @Column({ type: 'varchar', length: 64, nullable: true })
  previousSalary: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  revisedSalary: string | null;

  @Column('uuid', { nullable: true })
  previousDesignationId: string | null;

  @Column({ type: 'varchar', length: 200, nullable: true })
  previousDesignationName: string | null;

  @Column('uuid', { nullable: true })
  newDesignationId: string | null;

  @Column({ type: 'varchar', length: 200, nullable: true })
  newDesignationName: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  effectiveDate: string | null;

  @Column({ type: 'varchar', length: 24, default: 'pending' })
  status: 'pending' | 'approved' | 'rejected';

  @Column('uuid', { nullable: true })
  reviewedByUserId: string | null;

  @Column({ type: 'varchar', length: 200, nullable: true })
  reviewedByName: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  reviewedAt: Date | null;

  @Column({ type: 'text', nullable: true })
  reviewNote: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

export const HR_ENTITIES = [
  HrSettings,
  PromotionRequest,
  LeaveType,
  LeaveLedgerEntry,
  CompOffRequest,
  AttendanceRegularization,
  Shift,
  ShiftRosterEntry,
  EmployeePrivateDetails,
  EmployeeHistory,
  EmployeeOnboarding,
  SalaryStructure,
  InvestmentDeclaration,
  EmployeeLoan,
  LoanRecovery,
  CompanyAsset,
  AssetAssignment,
  PerformanceCycle,
  PerformanceGoal,
  PerformanceReview,
  Interview,
  InterviewFeedback,
  JobOffer,
  Announcement,
  TrainingCourse,
  TrainingEnrollment,
  Survey,
  SurveyResponse,
  HelpdeskTicket,
];
