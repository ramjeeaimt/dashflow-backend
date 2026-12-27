import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

/**
 * A phone that may sign in with Face ID, a fingerprint, or another biometric.
 * The fingerprint itself never leaves the phone and is never stored here.
 * The phone keeps a random secret; this row keeps only a hash of that secret.
 */
@Entity('biometric_credential')
@Index(['userId', 'deviceId'], { unique: true })
export class BiometricCredential {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  userId: string;

  @Column()
  deviceId: string;

  /** fingerprint, face, or biometric when the phone reports a general type. */
  @Column()
  biometricType: string;

  /** ios, android, or the platform name the app sends. */
  @Column()
  platform: string;

  @Column()
  secretHash: string;

  @Column({ type: 'timestamptz', nullable: true })
  lastUsedAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  revokedAt: Date | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
