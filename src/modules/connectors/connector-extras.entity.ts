import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';

@Entity('connector_policies')
export class ConnectorPolicy {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index({ unique: true })
  @Column({ type: 'uuid' })
  companyId: string;

  @Column({ type: 'boolean', default: true })
  allowEmployeeTokens: boolean;

  @Column({ type: 'boolean', default: true })
  requireAdminApproval: boolean;

  @Column({ type: 'int', default: 500 })
  defaultDailyLimit: number;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}

@Entity('connector_audit_logs')
export class ConnectorAuditLog {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ type: 'uuid' })
  companyId: string;

  @Index()
  @Column({ type: 'uuid', nullable: true })
  tokenId: string | null;

  @Column({ type: 'varchar', length: 120 })
  tokenName: string;

  @Column({ type: 'uuid', nullable: true })
  actorUserId: string | null;

  @Column({ type: 'varchar', length: 120, nullable: true })
  actorName: string | null;

  @Column({ type: 'varchar', length: 80 })
  toolName: string;

  @Column({ type: 'text' })
  summary: string;

  @Column({ type: 'varchar', length: 24, default: 'success' })
  status: 'success' | 'error' | 'rate_limited';

  @CreateDateColumn()
  createdAt: Date;
}
