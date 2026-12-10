import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';

/**
 * Reasons an employee can give for stepping out during the working day.
 * Official reasons count as work; personal ones are cut from work hours.
 * Lunch is deliberately absent: a 1-hour lunch is already auto-deducted
 * from any day over 6 hours, so logging it here would cut it twice.
 */
export const OFFICIAL_OUTING_REASONS = ['client_visit', 'field_work', 'office_errand'] as const;
export const PERSONAL_OUTING_REASONS = ['personal', 'bank', 'medical', 'other'] as const;
export const OUTING_REASONS = [...OFFICIAL_OUTING_REASONS, ...PERSONAL_OUTING_REASONS] as const;
export type OutingReason = (typeof OUTING_REASONS)[number];

export function isOfficialOutingReason(reason: string): boolean {
  return (OFFICIAL_OUTING_REASONS as readonly string[]).includes(reason);
}

/** One "Going Out" → "I'm Back" span inside an attendance day. */
@Entity('attendance_outings')
export class AttendanceOuting {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column()
  attendanceId: string;

  @Index()
  @Column()
  employeeId: string;

  @Column()
  reason: string;

  /** true = official (counts as work), false = personal (cut from work hours). */
  @Column({ default: false })
  isOfficial: boolean;

  @Column({ type: 'text', nullable: true })
  description: string | null;

  @Column({ type: 'time' })
  outTime: string;

  /** null while the employee is still out. */
  @Column({ type: 'time', nullable: true })
  inTime: string | null;

  @Column({ type: 'int', nullable: true })
  durationMinutes: number | null;

  @Column({ type: 'double precision', nullable: true })
  outLatitude: number | null;

  @Column({ type: 'double precision', nullable: true })
  outLongitude: number | null;

  @Column({ type: 'double precision', nullable: true })
  inLatitude: number | null;

  @Column({ type: 'double precision', nullable: true })
  inLongitude: number | null;

  /** Set when the outing was closed by check-out instead of "I'm Back". */
  @Column({ default: false })
  closedByCheckout: boolean;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
