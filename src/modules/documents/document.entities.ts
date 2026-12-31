import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
  Unique,
} from 'typeorm';

// What kind of document it is. Drives grouping in the library and the
// suggested recipients (letters → employees, proposals → clients).
export const DOCUMENT_CATEGORIES = [
  'experience_letter',
  'relieving_letter',
  'offer_letter',
  'appointment_letter',
  'recommendation_letter',
  'certificate',
  'policy',
  'proposal',
  'agreement',
  'other',
] as const;
export type DocumentCategory = (typeof DOCUMENT_CATEGORIES)[number];

export const RECIPIENT_TYPES = ['employee', 'client', 'email'] as const;
export type RecipientType = (typeof RECIPIENT_TYPES)[number];

/**
 * A designed document (letter, certificate, policy, proposal…).
 *
 * `design` is the editor's page model: page size plus pages of absolutely
 * positioned elements (text, image, shape, line). The server treats it as an
 * opaque JSON object; the frontend renders and sanitises it.
 */
@Entity('company_documents')
export class CompanyDocument {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ nullable: true })
  companyId: string;

  @Column({ length: 200 })
  title: string;

  @Column({ default: 'other' })
  category: string;

  @Column({ type: 'text', nullable: true })
  description: string | null;

  @Column({ type: 'simple-json' })
  design: Record<string, any>;

  /** Shown in "New document → My templates" so it can be reused. */
  @Column({ default: false })
  isTemplate: boolean;

  /** Published documents (policies) are visible to every employee in the company. */
  @Column({ default: false })
  isPublished: boolean;

  @Column({ type: 'timestamptz', nullable: true })
  publishedAt: Date | null;

  /** Employees are asked to confirm they have read it. */
  @Column({ default: false })
  requireAcknowledgement: boolean;

  @Column({ nullable: true })
  createdById: string;

  @Column({ nullable: true })
  createdByName: string;

  @Column({ type: 'varchar', nullable: true })
  updatedByName: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

/**
 * One copy of a document sent to one person. It keeps its own snapshot of the
 * design and the merge values, so later edits (or deleting the document)
 * never change what the recipient already received.
 */
@Entity('document_deliveries')
export class DocumentDelivery {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ nullable: true })
  companyId: string;

  @Index()
  @Column({ type: 'uuid', nullable: true })
  documentId: string | null;

  @Column({ length: 200 })
  title: string;

  @Column({ default: 'other' })
  category: string;

  @Column({ type: 'simple-json' })
  design: Record<string, any>;

  /** Merge-field values for this recipient, e.g. { name: 'Asha Rao' }. */
  @Column({ type: 'simple-json', nullable: true })
  variables: Record<string, string> | null;

  @Column({ default: 'employee' })
  recipientType: string;

  @Column({ type: 'uuid', nullable: true })
  employeeId: string | null;

  /** The employee's login, used to show the document in their app. */
  @Index()
  @Column({ type: 'uuid', nullable: true })
  userId: string | null;

  @Column({ type: 'uuid', nullable: true })
  clientId: string | null;

  @Column()
  recipientName: string;

  @Column({ type: 'varchar', nullable: true })
  recipientEmail: string | null;

  @Column({ type: 'varchar', nullable: true })
  subject: string | null;

  @Column({ type: 'text', nullable: true })
  message: string | null;

  /** Secret for the no-login link (/d/:token) used by clients and in emails. */
  @Index({ unique: true })
  @Column({ length: 64 })
  accessToken: string;

  @Column({ default: false })
  requireAcknowledgement: boolean;

  @Column({ default: false })
  emailed: boolean;

  @Column({ type: 'text', nullable: true })
  emailError: string | null;

  @Column({ nullable: true })
  sentById: string;

  @Column({ nullable: true })
  sentByName: string;

  @CreateDateColumn({ type: 'timestamptz' })
  sentAt: Date;

  @Column({ type: 'timestamptz', nullable: true })
  viewedAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  acknowledgedAt: Date | null;

  /** Revoked copies disappear from the employee's app and the link stops working. */
  @Column({ type: 'timestamptz', nullable: true })
  revokedAt: Date | null;

  /**
   * When the no-login link stops working (signed-in viewing is not affected).
   * Null on rows sent before this column: then sentAt + DOCUMENT_LINK_DAYS.
   */
  @Column({ type: 'timestamptz', nullable: true })
  expiresAt: Date | null;
}

/**
 * Logo + signature pack for documents. Companies can keep several packs;
 * activating one copies logo/signature onto Company so every document that
 * binds company_logo / company_signature stays on brand.
 */
@Entity('document_brands')
export class DocumentBrand {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ nullable: true })
  companyId: string;

  @Column({ length: 120 })
  name: string;

  @Column({ type: 'text', nullable: true })
  logo: string | null;

  @Column({ type: 'text', nullable: true })
  signature: string | null;

  @Column({ default: false })
  isActive: boolean;

  @Column({ nullable: true })
  createdById: string;

  @Column({ nullable: true })
  createdByName: string;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

/** An employee confirming they have read a published policy. */
@Entity('document_acknowledgements')
@Unique('UQ_document_ack_user', ['documentId', 'userId'])
export class DocumentAcknowledgement {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ type: 'uuid' })
  documentId: string;

  @Column({ nullable: true })
  companyId: string;

  @Column({ type: 'uuid' })
  userId: string;

  @Column({ type: 'uuid', nullable: true })
  employeeId: string | null;

  @Column({ nullable: true })
  name: string;

  @CreateDateColumn({ type: 'timestamptz' })
  acknowledgedAt: Date;
}
