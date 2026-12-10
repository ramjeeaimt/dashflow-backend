import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
  ManyToOne,
  JoinColumn,
  OneToMany,
  Unique,
} from 'typeorm';
import { User } from '../users/user.entity';
import { Company } from '../companies/company.entity';
import { Department } from '../departments/department.entity';
import { Designation } from '../designations/designation.entity';
import { Leave } from '../leaves/leave.entity';

@Entity()
@Unique(['companyId', 'employeeCode'])
export class Employee {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @ManyToOne(() => User)
  @JoinColumn()
  user: User;

  @Column()
  userId: string;

  @OneToMany(() => Leave, (leave) => leave.employee)
  leaves: Leave[];

  @Column({ nullable: true })
  employeeCode: string;

  @ManyToOne(() => Company)
  company: Company;

  @Column({ nullable: true })
  companyId: string;

  @ManyToOne(() => Employee)
  @JoinColumn()
  employee: Employee;

  @ManyToOne(() => Department, { nullable: true })
  @JoinColumn()
  department: Department;

  @Column({ nullable: true })
  departmentId: string;

  @ManyToOne(() => Designation, { nullable: true })
  @JoinColumn()
  designation: Designation;

  @Column({ nullable: true })
  designationId: string;

  @Column({ nullable: true })
  role: string;

  @Column({ type: 'date' })
  hireDate: Date;

  // Birth date (year optional in practice) — drives the daily birthday alert to admins.
  @Column({ type: 'date', nullable: true })
  dateOfBirth: Date;

  @Column({ nullable: true })
  salary: string;

  @Column({ nullable: true })
  manager: string;

  // Reporting line: the employee this person reports to (approves their requests).
  @Column({ type: 'uuid', nullable: true })
  reportingManagerId: string | null;

  // Regular shift (see hr/shifts). startTime/endTime below mirror it for check-in rules.
  @Column({ type: 'uuid', nullable: true })
  shiftId: string | null;

  @Column({ type: 'date', nullable: true })
  probationEndDate: string | null;

  @Column({ type: 'date', nullable: true })
  confirmationDate: string | null;

  // probation | confirmed | extended
  @Column({ type: 'varchar', nullable: true })
  confirmationStatus: string | null;

  @Column({ nullable: true })
  branch: string;

  @Column({ default: 'full-time' })
  employmentType: string;

  @Column({ default: 'active' })
  status: string;

  @Column({ default: false })
  workFromHome: boolean;

  @Column({
    type: 'enum',
    enum: ['office', 'remote', 'hybrid'],
    default: 'office',
  })
  employeeType: string;

  @Column({ nullable: true })
  address: string;

  @Column({ nullable: true })
  emergencyContact: string;

  @Column({ nullable: true })
  emergencyPhone: string;

  @Column({ type: 'simple-array', nullable: true })
  skills: string[];

  // ✅ Soft delete fla

  @Column({ default: false })
  isDeleted: boolean

  @Column({ name: 'avatar', nullable: true })
  avatar: string;



  @Column({ type: 'simple-json', nullable: true })
  documents: any[];

  @Column({ nullable: true })
  checkInTime: string;

  @Column({ nullable: true })
  startTime: string;

  @Column({ nullable: true })
  endTime: string;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
