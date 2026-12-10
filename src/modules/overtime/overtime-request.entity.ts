import { Entity, Column, PrimaryGeneratedColumn, ManyToOne, CreateDateColumn, UpdateDateColumn, JoinColumn, Index } from 'typeorm';
import { Employee } from '../employees/employee.entity';

/** Extra hours an employee asks to be paid for. Approved hours feed payroll. */
@Entity('overtime_requests')
export class OvertimeRequest {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @ManyToOne(() => Employee, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'employeeId' })
  employee: Employee;

  @Index()
  @Column({ type: 'uuid' })
  employeeId: string;

  @Index()
  @Column({ type: 'uuid', nullable: true })
  companyId: string;

  @Column({ type: 'date' })
  date: string;

  @Column({ type: 'float' })
  hours: number;

  @Column({ type: 'text', nullable: true })
  description: string;

  @Column({ default: 'pending' })
  status: string; // pending | approved | rejected

  @Column({ type: 'uuid', nullable: true })
  approvedById: string;

  @Column({ type: 'varchar', nullable: true })
  reviewedByName: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  reviewedAt: Date | null;

  @Column({ type: 'text', nullable: true })
  reviewNote: string | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
