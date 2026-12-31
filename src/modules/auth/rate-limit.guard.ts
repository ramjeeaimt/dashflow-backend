import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  Optional,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { DataSource } from 'typeorm';

/**
 * Rate limit for the public sign-in routes (login, register, check-email,
 * forgot-password, biometric login). No extra package.
 *
 * Each route counts two ways inside a window:
 *  - per caller IP (first x-forwarded-for entry, else the socket address)
 *  - per email in the body, if there is one, so one account cannot be guessed
 *    at from many addresses.
 * Over the limit the caller gets 429 until the window ends.
 *
 * Counts are kept in Postgres (table rate_limit_hit, from
 * src/migrations/2026-12-31-rate-limit.sql), so every server copy shares them.
 * If that table is missing or the query fails, the guard counts in this
 * process instead: the limiter never blocks a login because of itself.
 * RATE_LIMIT_STORE=memory skips the database.
 *
 * Limits can be changed per route group with env (calls per window, the
 * decorator number is the default): RATE_LIMIT_LOGIN_PER_MIN,
 * RATE_LIMIT_REGISTER_PER_MIN, RATE_LIMIT_CHECK_EMAIL_PER_MIN,
 * RATE_LIMIT_OTP_PER_MIN, RATE_LIMIT_RESET_PER_MIN.
 */
export const RATE_LIMIT_KEY = 'auth_rate_limit';

export interface RateLimitOptions {
  /** Most calls allowed in the window. */
  limit: number;
  /** Window length in milliseconds. */
  windowMs: number;
}

export const RateLimit = (limit: number, windowMs = 60_000) =>
  SetMetadata(RATE_LIMIT_KEY, { limit, windowMs } as RateLimitOptions);

const MAX_KEYS = 20_000;
const hits = new Map<string, { count: number; resetAt: number }>();

function take(key: string, opts: RateLimitOptions, now: number): number | null {
  if (hits.size >= MAX_KEYS) {
    for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    if (hits.size >= MAX_KEYS) hits.clear();
  }
  const row = hits.get(key);
  if (!row || row.resetAt <= now) {
    hits.set(key, { count: 1, resetAt: now + opts.windowMs });
    return null;
  }
  row.count += 1;
  return row.count > opts.limit ? row.resetAt : null;
}

/** Test helper: forget every count. */
export const clearRateLimits = () => hits.clear();

/** Route path ending -> env name that overrides the decorator limit. */
const LIMIT_ENV: [RegExp, string][] = [
  [/forgot-password\/send-otp\/?$/, 'RATE_LIMIT_OTP_PER_MIN'],
  [/forgot-password\/reset\/?$/, 'RATE_LIMIT_RESET_PER_MIN'],
  [/login\/?$/, 'RATE_LIMIT_LOGIN_PER_MIN'],
  [/check-email\/?$/, 'RATE_LIMIT_CHECK_EMAIL_PER_MIN'],
  [/register(\/account)?\/?$/, 'RATE_LIMIT_REGISTER_PER_MIN'],
];

function limitFor(path: string, fallback: number): number {
  const match = LIMIT_ENV.find(([re]) => re.test(path));
  if (!match) return fallback;
  const value = Number(process.env[match[1]]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/** After a failed database count, use memory for this long before trying again. */
const DB_RETRY_MS = 5 * 60_000;

@Injectable()
export class RateLimitGuard implements CanActivate {
  private readonly logger = new Logger(RateLimitGuard.name);
  private static dbOffUntil = 0;

  constructor(
    private readonly reflector: Reflector,
    @Optional() private readonly dataSource?: DataSource,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const meta = this.reflector.getAllAndOverride<RateLimitOptions>(RATE_LIMIT_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!meta) return true;

    const req = context.switchToHttp().getRequest();
    const path = String(req.route?.path || req.url || '').split('?')[0];
    const opts: RateLimitOptions = { ...meta, limit: limitFor(path, meta.limit) };
    const route = `${req.method} ${path}`;
    const forwarded = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
    const ip = forwarded || req.ip || req.socket?.remoteAddress || 'unknown';
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';

    const now = Date.now();
    const keys = [`${route}|ip|${ip}`];
    if (email) keys.push(`${route}|email|${email}`);

    let until = await this.takeShared(keys, opts, now);
    if (until === undefined) {
      until = Math.max(0, ...keys.map((key) => take(key, opts, now) || 0));
    }
    if (until) {
      const seconds = Math.max(1, Math.ceil((until - now) / 1000));
      throw new HttpException(
        `Too many attempts. Please wait ${seconds} seconds and try again.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return true;
  }

  /**
   * Count the keys in Postgres in one atomic upsert. Returns when the window
   * ends if a key is over the limit, 0 if not, or undefined when the database
   * could not be used (the caller then counts in memory).
   */
  private async takeShared(keys: string[], opts: RateLimitOptions, now: number): Promise<number | undefined> {
    if (!this.dataSource?.isInitialized) return undefined;
    if (String(process.env.RATE_LIMIT_STORE || '').toLowerCase() === 'memory') return undefined;
    if (RateLimitGuard.dbOffUntil > now) return undefined;

    const windowStart = Math.floor(now / opts.windowMs) * opts.windowMs;
    const resetAt = windowStart + opts.windowMs;
    try {
      const values = keys.map((_, i) => `($${i + 2}, $1, 1)`).join(', ');
      const rows: { count: number | string }[] = await this.dataSource.query(
        `INSERT INTO rate_limit_hit (key, window_start, count) VALUES ${values}
         ON CONFLICT (key, window_start) DO UPDATE SET count = rate_limit_hit.count + 1
         RETURNING count`,
        [new Date(windowStart), ...keys],
      );
      if (Math.random() < 0.01) {
        this.dataSource
          .query(`DELETE FROM rate_limit_hit WHERE window_start < now() - interval '1 hour'`)
          .catch(() => undefined);
      }
      return rows.some((row) => Number(row.count) > opts.limit) ? resetAt : 0;
    } catch (err: any) {
      RateLimitGuard.dbOffUntil = now + DB_RETRY_MS;
      const missing = err?.code === '42P01';
      this.logger.warn(
        missing
          ? 'rate_limit_hit table missing: run src/migrations/2026-12-31-rate-limit.sql. Counting in memory.'
          : `Shared rate limit failed, counting in memory: ${err?.message || err}`,
      );
      return undefined;
    }
  }
}
