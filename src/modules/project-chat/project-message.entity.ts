import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

/** One file shared in a project chat (image, video, or any document). */
export interface ChatAttachment {
  url: string;
  /** image | video | audio | file */
  kind: string;
  name: string;
  mime: string | null;
  size: number | null;
  publicId?: string | null;
}

/** A message in a project's team chat. */
@Entity('project_message')
@Index(['projectId', 'createdAt'])
export class ProjectMessage {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  projectId: string;

  @Column()
  companyId: string;

  @Column()
  senderUserId: string;

  @Column({ type: 'varchar', nullable: true })
  senderEmployeeId: string | null;

  @Column()
  senderName: string;

  @Column({ type: 'text', nullable: true })
  text: string | null;

  @Column({ type: 'simple-json', nullable: true })
  attachments: ChatAttachment[] | null;

  @CreateDateColumn()
  createdAt: Date;

  /** Set when the sender deletes it; the row stays so replies keep their place. */
  @Column({ type: 'timestamp', nullable: true })
  deletedAt: Date | null;
}
