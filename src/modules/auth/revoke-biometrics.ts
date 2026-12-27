import { Repository } from 'typeorm';
import { BiometricCredential } from './biometric-credential.entity';

/** A new password must not keep working through an old phone biometric. */
export async function revokeBiometricsForUser(
  repo: Repository<BiometricCredential>,
  userId: string,
) {
  await repo
    .createQueryBuilder()
    .update(BiometricCredential)
    .set({ revokedAt: new Date() })
    .where('"userId" = :userId', { userId })
    .andWhere('"revokedAt" IS NULL')
    .execute();
}
