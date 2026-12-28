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
    const { password, resetPasswordOtp, resetPasswordOtpExpires, ...rest } = this as any;
    return rest;
  }


  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}
