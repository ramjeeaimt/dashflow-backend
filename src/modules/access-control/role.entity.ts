import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  ManyToOne,
  ManyToMany,
  JoinTable,
  RelationId,
} from 'typeorm';
import { Company } from '../companies/company.entity';
import { Permission } from './permission.entity';

@Entity()
export class Role {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  name: string;

  @Column({ nullable: true })
  description: string;

  /**
   * Holders are admins of this role's company (full access), whatever the
   * role is called. Roles named "Admin" still count without it (older data).
   * Only a company admin may tick it; never on global or Super Admin roles.
   */
  @Column({ default: false })
  isAdmin: boolean;

  @ManyToOne(() => Company, { nullable: true })
  company: Company; // Null means global role (e.g., Super Admin)

  // Loaded with every role (no extra column) so callers can tell a company's
  // own role from a global one without joining the company.
  @RelationId((role: Role) => role.company)
  companyId: string | null;

  @ManyToMany(() => Permission)
  @JoinTable()
  permissions: Permission[];
}
