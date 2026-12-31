import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  ManyToOne,
} from 'typeorm';
import { User } from '../users/user.entity';

@Entity()
export class AuditLog {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @ManyToOne(() => User)
  user: User;

  @Column()
  userId: string;

  @Column()
  action: string; // e.g., 'GRANT_PERMISSION', 'UPDATE_ROLE'

  @Column()
  resource: string; // e.g., 'access-control'

  @Column('simple-json', { nullable: true })
  details: any;

  @Column({ nullable: true })
  ipAddress: string;

  /** The company acted on (not the actor's main company). */
  @Column({ type: 'varchar', nullable: true })
  companyId: string | null;

  @CreateDateColumn()
  createdAt: Date;
}
