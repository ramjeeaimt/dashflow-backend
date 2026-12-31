import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
  ManyToOne,
  JoinColumn,
} from 'typeorm';
import { Company } from '../../companies/company.entity';
import { Employee } from '../../employees/employee.entity';
import { Attendance } from '../../attendance/attendance.entity';
@Entity()
export class Payroll {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @ManyToOne(() => Company)
  @JoinColumn({ name: 'companyId' })
  company: Company;

  @Column({ type: 'uuid', nullable: true })
  companyId: string;

  @ManyToOne(() => Employee)
  @JoinColumn({ name: 'employeeId' })
  employee: Employee;

  @Column({ type: 'uuid' })
  employeeId: string;

  @ManyToOne(() => Attendance, (attendance) => attendance.payrolls, {
    nullable: true,
  })
  @JoinColumn({ name: 'attendanceId' })
  attendance: Attendance;

  @Column({ type: 'uuid', nullable: true })
  attendanceId: string;

  @Column({ type: 'float', default: 0 })
  basicSalary: number;

  @Column({ type: 'float', default: 0 })
  allowances: number;

  @Column({ type: 'float',  default: 0 })
  deductions: number;

  @Column({ type: 'float', default: 0 })
  leaveDeduction: number;

  @Column({ type: 'float', default: 0 })
  halfDeduction: number;

  @Column({ type: 'float', default: 0})
  netSalary: number;

  @Column()
  month: number;

  @Column()
  year: number;

  @Column({ type: 'int', default: 0 })
  totalWorkingDays: number;

  @Column({ type: 'float', default: 0 })
  workDays: number;

  @Column({ type: 'float', default: 0 })
  paidLeaves: number;

  @Column({ type: 'float', default: 0 })
  unpaidLeaves: number;

  @Column({ type: 'float', default: 0 })
  overtime: number;

  @Column({ type: 'int', default: 8 })
  workingHoursPerDay: number;

  @Column({ type: 'float', default: 100 })
  overtimeRate: number;

  @Column({ type: 'float', default: 4 })
  freeLeaves: number;

  @Column({ type: 'int', default: 50 })
  halfDayPercent: number;

  @Column({ default: 'draft' })
  status: string;

  @Column({ default: 'pending' })
  financeStatus: string;

  @Column({ type: 'int', default: 0 })
  holidaysCount: number;

  @Column({ type: 'int', default: 0 })
  halfDaysCount: number;

  @Column({ type: 'int', default: 0 })
  lateCount: number;

  @Column({ type: 'int', default: 0 })
  lateDeductionCount: number;

  @Column({ type: 'float', default: 0 })
  lateDeductionAmount: number;

  @Column({ type: 'float', default: 0 })
  rejectedLeaveDeductionDays: number;

  @Column({ type: 'float', default: 0 })
  rejectedLeaveDeductionAmount: number;

  @Column({ type: 'text', nullable: true })
  notes: string;

  @Column({ type: 'text', nullable: true })
  customPayslipHtml: string;

  @Column({ type: 'text', nullable: true })
  customEmailBodyHtml: string;

  // ── Salary hold ─────────────────────────────────────────────────────
  // Part (or all) of this month's net salary is kept back and paid later.
  //  - exit_final:       final month(s) of a leaving employee, paid
  //                      `holdReleaseDays` after their last working day
  //  - joining_security: N days of salary kept from the joining month,
  //                      paid back after the employee exits
  //  - manual:           an admin put the payslip on hold
  @Column({ type: 'varchar', nullable: true })
  holdType: 'exit_final' | 'joining_security' | 'manual' | null;

  // Amount kept back. Equals netSalary for a full hold, less for a part hold.
  @Column({ type: 'float', default: 0 })
  heldAmount: number;

  // Earliest day the held amount may be paid. Null while not yet known
  // (e.g. joining security of someone who still works here).
  @Column({ type: 'date', nullable: true })
  holdReleaseDate: string | null;

  // Day the held amount was actually paid out.
  @Column({ type: 'date', nullable: true })
  holdReleasedOn: string | null;

  // ── Reopen ──────────────────────────────────────────────────────────
  // Set when an admin moved a sent or paid payslip back to draft. Its loan
  // recoveries and claim links stay (the money really moved), so deleting a
  // reopened draft does not give them back. See FinanceService.reopenPayroll.
  @Column({ type: 'timestamptz', nullable: true })
  reopenedAt: Date | null;

  @Column({ type: 'varchar', nullable: true })
  reopenedBy: string | null;

  @Column({ type: 'text', nullable: true })
  reopenReason: string | null;

  /** Status the payslip had before it was reopened (sent / paid). */
  @Column({ type: 'varchar', nullable: true })
  reopenedFromStatus: string | null;

  // ── Statutory deductions and extras (hr module) ──
  @Column({ type: 'float', default: 0 }) pfEmployee: number;
  @Column({ type: 'float', default: 0 }) pfEmployer: number;
  @Column({ type: 'float', default: 0 }) esiEmployee: number;
  @Column({ type: 'float', default: 0 }) esiEmployer: number;
  @Column({ type: 'float', default: 0 }) professionalTax: number;
  @Column({ type: 'float', default: 0 }) tds: number;
  @Column({ type: 'float', default: 0 }) loanRecovery: number;
  @Column({ type: 'float', default: 0 }) reimbursement: number;

  /** Earnings split (basic / HRA / allowances) and how each deduction was worked out. */
  @Column({ type: 'jsonb', nullable: true })
  statutory: Record<string, any> | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}