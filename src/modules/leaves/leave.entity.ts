import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
  ManyToOne,
  JoinColumn,
} from 'typeorm';
import { Employee } from '../employees/employee.entity';
import { IsOptional, IsString } from 'class-validator';

@Entity()
export class Leave {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  // @ManyToOne(() => Employee)
  // @JoinColumn()
  // employee: Employee;

  // @Column()
  // employeeId: string;

  // Is line ko update karo -> @JoinColumn({ name: 'employeeId' })
  @ManyToOne(() => Employee)
  @JoinColumn({ name: 'employeeId' })
  employee: Employee;

  @Column()
  employeeId: string;

  @Column({ type: 'date' })
  startDate: string;

  @Column({ type: 'date' })
  endDate: string;

  @Column()
  reason: string;

  // PENDING, APPROVED, REJECTED (upper case; older rows were made upper case by
  // migrations/2027-01-01-group3-attendance-leave.sql)
  @Column({ default: 'PENDING' })
  status: string;

  @Column()
  type: string; // sick, casual, earned, etc.

  @Column({ type: 'text', nullable: true })
  @IsString()
  @IsOptional()
  adminComment?: string;

  @Column({ type: 'text', nullable: true })
  @IsString()
  @IsOptional()
  reviewedBy?: string;

  @Column({ type: 'text', nullable: true })
  @IsString()
  @IsOptional()
  reviewedByName?: string;

  @Column({ type: 'numeric', default: 1, nullable: true })
  @IsOptional()
  deductDays?: number;

  // ── Leave policy (hr module) ──
  @Column({ type: 'uuid', nullable: true })
  leaveTypeId?: string | null;

  /** Working days the leave covers (0.5 for a half day). */
  @Column({ type: 'float', nullable: true })
  days?: number | null;

  @Column({ default: false })
  halfDay?: boolean;

  // ── First-level approval by the reporting manager ──
  /** null (no manager step) | pending | approved | rejected */
  @Column({ type: 'varchar', nullable: true })
  managerStatus?: string | null;

  @Column({ type: 'uuid', nullable: true })
  managerEmployeeId?: string | null;

  @Column({ type: 'varchar', nullable: true })
  managerName?: string | null;

  @Column({ type: 'text', nullable: true })
  managerComment?: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  managerActedAt?: Date | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}

