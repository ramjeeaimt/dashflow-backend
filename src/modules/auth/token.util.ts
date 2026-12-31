import { createHmac, timingSafeEqual } from 'crypto';

/** Same fallback for signing and checking, and only outside production. */
const DEV_SECRET = 'dashflow-local-development-only';

/**
 * How long a login lasts when JWT_EXPIRES_IN is not set (was 365 days). The
 * phone app signs back in with Face ID / fingerprint when it runs out.
 */
export const DEFAULT_TOKEN_TTL = '30d';

/** "Sign in as" sessions are for a quick look, not for keeping. */
export const IMPERSONATION_TTL = '8h';

export function jwtSecret(): string {
  const secret = (process.env.JWT_SECRET || '').trim();
  if (secret) return secret;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET is not set. Refusing to sign logins with a known default.');
  }
  return DEV_SECRET;
}

/**
 * Short fingerprint of the current password, carried in the token. When the
 * password changes the fingerprint no longer matches, so old logins stop.
 */
export function passwordStamp(passwordHash: string | null | undefined): string {
  return createHmac('sha256', jwtSecret())
    .update(String(passwordHash || ''))
    .digest('hex')
    .slice(0, 16);
}

/** What is stored for a password-reset code, so the database never holds the code itself. */
export function otpHash(userId: string, otp: string): string {
  return createHmac('sha256', jwtSecret()).update(`${userId}:${otp}`).digest('hex');
}

export function sameText(a: string, b: string): boolean {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}
