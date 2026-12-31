import { Entity, PrimaryGeneratedColumn, Column, ManyToOne, CreateDateColumn, Index } from 'typeorm';
import { Client } from '../clients/client.entity';

/** Postgres returns decimal columns as strings; read them back as numbers. */
const money = {
  to: (v: any) => v,
  from: (v: any) => (v === null || v === undefined ? v : Number(v)),
};

/** Invoice life: draft (saved, not emailed yet) -> sent -> paid, or cancelled. */
export const INVOICE_STATUSES = ['draft', 'sent', 'paid', 'cancelled'] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

/** One line on the invoice. */
export interface InvoiceItem {
  service: string;
  phase?: string | null;
  quantity: number;
  price: number;
  amount: number;
}

@Entity('invoices')
export class Invoice {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  invoiceNumber: string;

  /** Grand total the client pays (subtotal + tax). */
  @Column({ type: 'decimal', precision: 12, scale: 2, transformer: money })
  amount: number;

  @Column({ default: 'draft' })
  status: string;

  @CreateDateColumn()
  issuedAt: Date;

  @ManyToOne(() => Client, (client) => client.invoices, { nullable: true })
  client: Client | null;

  @Column({ nullable: true })
  clientEmail: string;

  @Column({ nullable: true })
  clientName: string;

  @Column({ nullable: true })
  projectId: string;

  @Column({ nullable: true })
  projectName: string;

  /** Company that issued the invoice. Numbers run per company. */
  @Index()
  @Column({ type: 'uuid', nullable: true })
  companyId: string | null;

  /** Running number inside the company (1, 2, 3 ...); invoiceNumber is built from it. */
  @Column({ type: 'int', nullable: true })
  sequenceNo: number | null;

  @Column({ type: 'jsonb', nullable: true })
  items: InvoiceItem[] | null;

  /** Before tax. */
  @Column({ type: 'decimal', precision: 12, scale: 2, nullable: true, transformer: money })
  subtotal: number | null;

  /** Percent, for example 18. */
  @Column({ type: 'decimal', precision: 5, scale: 2, nullable: true, transformer: money })
  taxRate: number | null;

  @Column({ type: 'decimal', precision: 12, scale: 2, nullable: true, transformer: money })
  taxAmount: number | null;

  /** cgst_sgst (same state), igst (other state) or none (export / no tax). */
  @Column({ type: 'varchar', length: 20, nullable: true })
  taxType: string | null;

  @Column({ type: 'varchar', length: 3, nullable: true })
  currency: string | null;

  /** The client's GST number, as typed on the invoice form. */
  @Column({ type: 'varchar', nullable: true })
  clientGstNumber: string | null;

  @Column({ type: 'date', nullable: true })
  dueDate: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  sentAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  paidAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  cancelledAt: Date | null;

  /** Payment reference or reason for cancelling. */
  @Column({ type: 'text', nullable: true })
  statusNote: string | null;
}
