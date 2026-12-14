import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

@Entity('assistant_usage')
export class AssistantUsage {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  userId: string;

  @Column({ nullable: true })
  companyId: string;

  @Column()
  period: string;

  @Column({ type: 'int', default: 0 })
  tokensUsed: number;

  @UpdateDateColumn()
  updatedAt: Date;
}

@Entity('assistant_reminder')
export class AssistantReminder {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  userId: string;

  @Column({ nullable: true })
  companyId: string;

  @Column()
  title: string;

  @Column({ type: 'text', nullable: true })
  note: string;

  @Column({ type: 'timestamp', nullable: true })
  remindAt: Date;

  @CreateDateColumn()
  createdAt: Date;
}
