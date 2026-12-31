import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
  ManyToOne,
  ManyToMany,
  JoinTable,
  BeforeInsert,
  BeforeUpdate,
} from 'typeorm';
import * as bcrypt from 'bcryptjs';
import { Company } from '../companies/company.entity';
import { Department } from '../departments/department.entity';
import { Role } from '../access-control/role.entity';
import { Permission } from '../access-control/permission.entity';

@Entity('user')
export class User {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ unique: true })
  email: string;

  @Column()
  password: string;

  @Column()
  firstName: string;

  @Column()
  lastName: string;

  @Column({ nullable: true })
  phone: string;

  @Column({ default: true })
  isActive: boolean;

  @Column({ nullable: true })
  resetPasswordOtp: string;

  @Column({ type: 'timestamptz', nullable: true })
  resetPasswordOtpExpires: Date;

  /** Reset codes sent and wrong tries in the current hour (all codes together). */
  @Column({ type: 'timestamptz', nullable: true })
  resetOtpWindowStart: Date | null;

  @Column({ type: 'int', default: 0 })
  resetOtpSends: number;

  @Column({ type: 'int', default: 0 })
  resetOtpFails: number;

  /** New email waiting for the code sent to the current (old) address. */
  @Column({ type: 'varchar', nullable: true })
  pendingEmail: string | null;

  @Column({ type: 'varchar', nullable: true })
  emailChangeOtp: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  emailChangeOtpExpires: Date | null;

  @ManyToOne(() => Company, (company) => company.users)
  company: Company;

  @ManyToMany(() => Company)
  @JoinTable({ name: 'user_companies' })
  companies: Company[];

  @ManyToOne(() => Department, (department) => department.users, {
    nullable: true,
  })
  department: Department;

  @ManyToMany(() => Role)
  @JoinTable()
  roles: Role[];

  @ManyToMany(() => Permission)
  @JoinTable()
  permissions: Permission[];


  @BeforeInsert()
  @BeforeUpdate()
  async hashPassword() {
    if (this.password && !this.password.startsWith('$2a$') && !this.password.startsWith('$2b$')) {
      this.password = await bcrypt.hash(this.password, 10);
    }
  }

  /** Never let a password hash or reset code reach an API response, whatever route returns a user. */
  toJSON() {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const {
      password, resetPasswordOtp, resetPasswordOtpExpires,
      resetOtpWindowStart, resetOtpSends, resetOtpFails,
      emailChangeOtp, emailChangeOtpExpires,
      ...rest
    } = this as any;
    return rest;
  }


  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
