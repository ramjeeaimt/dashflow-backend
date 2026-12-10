import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
  ManyToOne,
  JoinColumn,
  Index,
} from 'typeorm';
import { Employee } from '../employees/employee.entity';

// How the person is leaving.
export const EXIT_TYPES = [
  'resignation',
  'termination',
  'retirement',
  'contract_end',
  'absconding',
] as const;
export type ExitType = (typeof EXIT_TYPES)[number];

// Lifecycle:
//   requested ──approve──▶ notice_period ──complete──▶ completed
//       │                       │
//       ├──reject──▶ rejected    └──cancel──▶ withdrawn
//       └──withdraw (employee)──▶ withdrawn
export const EXIT_STATUSES = [
  'requested',
  'notice_period',
  'rejected',
  'withdrawn',
  'completed',
] as const;
export type ExitStatus = (typeof EXIT_STATUSES)[number];

/** Statuses in which an exit is still open (blocks starting another one). */
export const OPEN_EXIT_STATUSES: ExitStatus[] = ['requested', 'notice_period'];

export interface ExitChecklistItem {
  key: string;
  label: string;
  done: boolean;
  doneById?: string | null;
  doneByName?: string | null;
  doneAt?: string | null;
}

export interface ExitInterview {
  rating?: number | null; // 1-5 overall experience
  primaryReason?: string | null;
  feedback?: string | null;
  wouldRejoin?: boolean | null;
  wouldRecommend?: boolean | null;
  conductedOn?: string | null;
}

export interface ExitSettlement {
  pendingSalary?: number;
  leaveEncashment?: number;
  bonus?: number;
  otherEarnings?: number;
  noticeRecovery?: number;
  otherDeductions?: number;
  netAmount?: number;
  status?: 'pending' | 'paid';
  paidOn?: string | null;
  notes?: string | null;
}

@Entity('employee_exits')
export class EmployeeExit {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ nullable: true })
  companyId: string;

  @Index()
  @Column()
  employeeId: string;

  @ManyToOne(() => Employee, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'employeeId' })
  employee: Employee;

  @Column({ default: 'resignation' })
  type: string;

  @Column({ default: 'requested' })
  status: string;

  @Column({ type: 'text', nullable: true })
  reason: string | null;

  // Day the resignation / termination notice was given
  @Column({ type: 'date' })
  noticeDate: string;

  @Column({ type: 'int', default: 30 })
  noticePeriodDays: number;

  // Last working day the employee asked for (resignations)
  @Column({ type: 'date', nullable: true })
  requestedLastDay: string | null;

  // Last working day agreed by the company
  @Column({ type: 'date', nullable: true })
  lastWorkingDay: string | null;

  @Column({ type: 'simple-json', nullable: true })
  checklist: ExitChecklistItem[];

  @Column({ type: 'simple-json', nullable: true })
  exitInterview: ExitInterview | null;

  @Column({ type: 'simple-json', nullable: true })
  settlement: ExitSettlement | null;

  @Column({ type: 'text', nullable: true })
  adminNote: string | null;

  @Column({ nullable: true })
  initiatedById: string;

  @Column({ nullable: true })
  initiatedByName: string;

  @Column({ nullable: true })
  decidedById: string;

  @Column({ nullable: true })
  decidedByName: string;

  @Column({ type: 'timestamptz', nullable: true })
  decidedAt: Date;

  @Column({ nullable: true })
  completedByName: string;

  @Column({ type: 'timestamptz', nullable: true })
  completedAt: Date;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
