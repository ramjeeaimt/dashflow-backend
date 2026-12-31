import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
  ManyToOne,
  JoinColumn,
  OneToMany,
  Index,
} from 'typeorm';
import { Employee } from '../employees/employee.entity';
import { Payroll } from '../finance/entities/payroll.entity';
import { AttendanceOuting } from './attendance-outing.entity';

@Entity('attendance')
// One row per person per day. Made by migrations/2026-12-31-attendance-geofence-and-unique-day.sql
// (only when old duplicates are cleaned up); synchronize: false so auto-sync never builds or drops it.
@Index('UQ_attendance_employee_date', { synchronize: false })
export class Attendance {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @ManyToOne(() => Employee)
  @JoinColumn()
  employee: Employee;

  @Column()
  employeeId: string;

  @OneToMany(() => Payroll, (payroll) => payroll.attendance)
  payrolls: Payroll[];

  // @Column()
  // companyId:String;

  @Column({ type: 'date' })
  date: Date;

  @Column({ type: 'time', nullable: true })
  checkInTime: string;

  @Column({ type: 'time', nullable: true })
  checkOutTime: string;

  @Column({
    type: 'enum',
    enum: ['present', 'absent', 'leave', 'half-day', 'early_departure', 'late', 'early_checkin', 'wfh'],
    default: 'present'
  })

  status: string;

  @Column({ type: 'decimal', precision: 5, scale: 2, nullable: true })
  workHours: number;

  @Column({ type: 'decimal', precision: 5, scale: 2, nullable: true })
  overtime: number;

  @Column({ nullable: true })
  notes: string;

  @Column({ nullable: true })
  location: string;

  /** Minutes spent out for personal reasons: cut from workHours. */
  @Column({ type: 'int', default: 0 })
  personalAwayMinutes: number;

  /** Minutes spent out on official work: still counted as work. */
  @Column({ type: 'int', default: 0 })
  officialAwayMinutes: number;

  /** True while the employee has stepped out and not yet come back. */
  @Column({ default: false })
  isOut: boolean;

  /** Mid-day outings, attached by the service when it returns a record. Not a column. */
  outings?: AttendanceOuting[];

  /** Checked out before the shift end (roster, then the person's shift, then company closing time). Kept apart from status. */
  @Column({ default: false })
  leftEarly: boolean;

  @Column({ default: false })
  lateDeductionWaived: boolean;

  @Column({ type: 'text', nullable: true })
  lateDeductionWaivedBy?: string | null;

  @Column({ type: 'text', nullable: true })
  lateDeductionWaivedReason?: string | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
