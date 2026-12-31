import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
  OneToMany,
} from 'typeorm';
import { User } from '../users/user.entity';
import { Department } from '../departments/department.entity';

@Entity()
export class Company {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  name: string;

  @Column({ nullable: true })
  website: string;

  @Column({ nullable: true })
  industry: string;

  @Column({ nullable: true })
  size: string; // e.g., '1-10', '11-50'

  @Column({ nullable: true })
  logo: string; // URL

  @Column({ nullable: true })
  payslipSignature: string; // URL

  @Column('text', { nullable: true })
  payslipEmailTemplate: string; // HTML string (Attachment)

  @Column('text', { nullable: true })
  salaryEmailBodyTemplate: string; // HTML string (Email Body)

  @Column({ unique: true })
  email: string;

  @Column({ nullable: true })
  address: string;

  @Column({ nullable: true })
  city: string;

  @Column({ nullable: true })
  postalCode: string;

  @Column({ nullable: true })
  country: string;

  @Column({ nullable: true })
  phone: string;

  @Column({ nullable: true })
  timezone: string;

  @Column({ nullable: true })
  currency: string;

  @Column('simple-json', { nullable: true })
  workingDays: string[]; // e.g., ['Monday', 'Tuesday']

  @Column({ nullable: true })
  workingHoursStart: string; // e.g., '09:00 AM'

  @Column({ nullable: true })
  workingHoursEnd: string; // e.g., '05:00 PM'

  @Column({ default: false })
  enableTimeTracking: boolean;

  @Column({ default: false })
  enableScreenMonitoring: boolean;

  @Column({ default: false })
  enablePayroll: boolean;

  @Column({ nullable: true })
  openingTime: string; // HH:mm format

  @Column({ nullable: true })
  closingTime: string; // HH:mm format

  // ── Attendance Policy ──────────────────────────────────────────────
  @Column({ type: 'int', default: 0 })
  lateThresholdMinutes: number; // minutes after openingTime before marked late

  @Column({ type: 'int', default: 60 })
  earlyCheckInBuffer: number; // minutes before openingTime check-in is allowed

  @Column({ type: 'int', default: 240 })
  checkInCutoffMinutes: number; // minutes after openingTime after which check-in is blocked

  // Office geofence. All three empty = no office location set, so check-in is not geofenced.
  @Column({ type: 'double precision', nullable: true })
  officeLatitude: number | null;

  @Column({ type: 'double precision', nullable: true })
  officeLongitude: number | null;

  @Column({ type: 'int', nullable: true })
  officeRadiusMeters: number | null; // metres; empty = 350

  @Column({ type: 'int', default: 4 })
  halfDayMinHours: number; // hours worked that constitutes a half-day

  @Column({ type: 'int', default: 12 })
  casualLeavesPerYear: number; // number of casual leaves allowed per year


  @Column({ type: 'int', default: 50 })
  halfDayPayPercent: number; // pay % for a half-day (affects payroll)

  @Column({ default: true })
  enableLateEmailAlert: boolean; // send warning email on late check-in

  @Column({ default: true })
  enableLateDeduction: boolean; // deduct half-day salary for late check-in (can be waived by admin)

  @Column({ default: true })
  enableCheckInEmailAlert: boolean; // send alert email on check-in

  @Column({ default: true })
  enableCheckOutEmailAlert: boolean; // send alert email on check-out

  @Column({ nullable: true })
  attendanceAlertEmails: string; // comma-separated admin emails for attendance alerts

  @Column({ nullable: true })
  payrollAlertEmails: string; // comma-separated emails for payroll alerts

  @Column({ nullable: true })
  activeEmailTemplateId: string; // The selected global email template

  @Column({ nullable: true, default: 'second_saturday_half_day' })
  saturdayRule: string; // 'all_working' | 'all_off' | 'all_half_day' | 'second_saturday_half_day' | 'second_saturday_off' | 'second_fourth_saturday_off'

  @Column({ type: 'jsonb', nullable: true, default: () => "'[]'" })
  holidays: Array<{
    id: string;
    name: string;
    date: string;
    type: 'full' | 'half';
    description?: string;
    category?: string;
  }>;

  // ── Finance & Payroll Policies ─────────────────────────────────────
  @Column({ type: 'int', default: 0 })
  allowanceAmount: number;

  @Column({ type: 'enum', enum: ['fixed', 'variable'], default: 'fixed' })
  overtimePolicy: string;

  @Column({ type: 'int', default: 0 })
  overtimeRatePerHour: number;

  @Column({ type: 'float', default: 100.0 })
  overtimeMultiplier: number;

  // ── Salary hold policy ─────────────────────────────────────────────
  // Months of salary kept back when an employee leaves (0 = off). The
  // month of the last working day, and the N-1 months before it, are put
  // on hold when generated.
  @Column({ type: 'int', default: 0 })
  exitHoldMonths: number;

  // Days of salary kept back from the joining month as security (0 = off).
  // Paid back with the final settlement.
  @Column({ type: 'int', default: 0 })
  joiningHoldDays: number;

  // Days after the last working day when held salary becomes payable.
  @Column({ type: 'int', default: 45 })
  holdReleaseDays: number;

  // ── Reward System ──────────────────────────────────────────────────
  @Column({ default: false })
  enableRewardSystem: boolean;

  @Column({ type: 'int', default: 10 })
  rewardPointsPerDay: number; // points earned for on-time attendance

  @Column({ type: 'int', default: 5 })
  rewardPointsLateDeduction: number; // points deducted for late check-in

  @Column({ type: 'int', default: 100 })
  rewardRedemptionThreshold: number; // points required to claim a reward

  @Column({ nullable: true })
  rewardDescription: string; // what the employee earns (e.g. "Gift voucher ₹500")

  // ── Subscription (manual billing, no payment gateway) ──────────────
  @Column({ default: 'trial' })
  plan: string; // trial | basic | business | enterprise

  @Column({ type: 'timestamptz', nullable: true })
  trialEndsAt: Date;

  @Column({ type: 'timestamptz', nullable: true })
  subscriptionEndsAt: Date;

  @Column({ type: 'text', nullable: true })
  planNote: string | null;

  // Every trial extension, activation and request, newest first:
  // { id, at, by, action, plan, months, days, amount, reference, paidOn, note, endsAt }
  @Column({ type: 'jsonb', nullable: true, default: () => "'[]'" })
  planHistory: any[];

  // An upgrade / renewal asked for by the company's admin, waiting for payment.
  // { plan, months, message, at, byName, byEmail }
  @Column({ type: 'jsonb', nullable: true })
  planRequest: any | null;

  @Column({ default: 'active' })
  status: string; // active, blocked

  @Column({ default: false })
  isDeleted: boolean;

  @OneToMany(() => User, (user) => user.company)
  users: User[];

  @OneToMany(() => Department, (department) => department.company)
  departments: Department[];

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
