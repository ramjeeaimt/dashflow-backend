import { UnauthorizedException } from '@nestjs/common';
import { timingSafeEqual } from 'crypto';

/**
 * Platform cron URLs (Vercel and any other host without a long-lived
 * process) send `Authorization: Bearer <CRON_SECRET>`. Without CRON_SECRET
 * the URLs only work outside production.
 */
export function assertCronRequest(req: any): void {
  if (!cronAuthorized(req)) {
    throw new UnauthorizedException('Invalid cron secret.');
  }
}

export function cronAuthorized(req: any): boolean {
  const secret = process.env.CRON_SECRET || '';
  const header = String(req?.headers?.authorization || '');
  const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
  if (!secret) return process.env.NODE_ENV !== 'production';
  return same(token, secret);
}

function same(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
