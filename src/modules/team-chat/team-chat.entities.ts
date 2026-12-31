import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';

@Entity('chat_channels')
export class ChatChannel {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ type: 'uuid' })
  companyId: string;

  @Column({ type: 'varchar', length: 120 })
  name: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  description: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  topic: string | null;

  @Column({ type: 'boolean', default: false })
  isArchived: boolean;

  @Column({ type: 'varchar', length: 20, default: 'public' })
  type: 'public' | 'private' | 'dm';

  @Column({ type: 'uuid', nullable: true })
  createdByUserId: string | null;

  @Index()
  @Column({ type: 'varchar', length: 120, nullable: true })
  dmKey: string | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}

@Entity('chat_channel_members')
@Index(['channelId', 'userId'], { unique: true })
export class ChatChannelMember {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ type: 'uuid' })
  channelId: string;

  @Index()
  @Column({ type: 'uuid' })
  userId: string;

  @Column({ type: 'varchar', length: 20, default: 'member' })
  role: 'owner' | 'member';

  @Column({ type: 'timestamp', nullable: true })
  lastReadAt: Date | null;

  @Column({ type: 'boolean', default: false })
  isStarred: boolean;

  /** No toast, sound or push for this channel, except when @mentioned. */
  @Column({ type: 'boolean', default: false })
  isMuted: boolean;

  @CreateDateColumn()
  joinedAt: Date;
}

export interface ChatAttachment {
  url: string;
  name: string;
  mimeType: string;
  size: number;
}

@Entity('chat_messages')
export class ChatMessage {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ type: 'uuid' })
  channelId: string;

  @Index()
  @Column({ type: 'uuid' })
  companyId: string;

  @Column({ type: 'uuid' })
  senderUserId: string;

  @Column({ type: 'varchar', length: 120 })
  senderName: string;

  @Column({ type: 'varchar', length: 500, nullable: true })
  senderAvatar: string | null;

  @Index()
  @Column({ type: 'uuid', nullable: true })
  parentId: string | null;

  @Column({ type: 'text' })
  content: string;

  @Column({ type: 'simple-json', nullable: true })
  attachments: ChatAttachment[] | null;

  @Column({ type: 'simple-json', nullable: true })
  reactions: Record<string, string[]> | null;

  @Column({ type: 'boolean', default: false })
  isPinned: boolean;

  @Column({ type: 'boolean', default: false })
  isEdited: boolean;

  @Column({ type: 'boolean', default: false })
  isDeleted: boolean;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
