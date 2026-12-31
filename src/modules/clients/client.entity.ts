import { Entity, PrimaryGeneratedColumn, Column, OneToMany, CreateDateColumn } from 'typeorm';
import { Invoice } from '../invoices/invoice.entity';
import { Project } from '../projects/entities/project.entity';


@Entity('clients')
export class Client {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  name: string;

  @Column()
  email: string;

  @Column({ nullable: true })
  phone: string;

  @Column({ nullable: true })
  company: string;

  // Address Fields
  @Column({ nullable: true })
  address1: string;

  @Column({ nullable: true })
  city: string;

  @Column({ nullable: true })
  state: string;

  @Column({ nullable: true })
  country: string;

  @Column({ nullable: true })
  pincode: string;

  @OneToMany(() => Project, (project) => project.client)
  projects: Project[];

  // Status & Metadata
  @Column({ default: 'Lead' })
  status: string;

  @Column({ default: 'Website' })
  source: string;

  @Column({ default: 'Medium' })
  priority: string;

  // Postgres returns decimals as strings; read the budget back as a number.
  @Column({
    type: 'decimal', precision: 12, scale: 2, default: 0,
    transformer: { to: (v: any) => v, from: (v: any) => (v === null || v === undefined ? v : Number(v)) },
  })
  budget: number;

  @Column({ nullable: true })
  followUpDate: Date;

  @Column({ nullable: true })
  lastContacted: Date;

  @OneToMany(() => Invoice, (invoice) => invoice.client)
  invoices: Invoice[];

  @Column({ nullable: true })
  invoiceMessage: string;

  @Column({ nullable: true })
  logo: string;

  @Column({ type: 'simple-array', nullable: true })
  documents: string[];

  @Column({ nullable: true })
  companyId: string;

  @CreateDateColumn()
  createdAt: Date;
}