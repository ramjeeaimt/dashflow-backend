import type { User } from '../users/user.entity';

export interface CachedUser {
  user: User;
  expiresAt: number;
}

/**
 * Signed-in users, kept for a few seconds so every request does not re-run a
 * six-table join. It lives in its own file so any module can clear an entry the
 * moment someone's access changes, without importing the JWT strategy.
 */
export const userCache = new Map<string, CachedUser>();

type Listener = (userId: string | null) => void;
const listeners = new Set<Listener>();

/** Called with a user id, or null when everybody must be re-checked. */
export function onAuthChanged(listener: Listener): void {
  listeners.add(listener);
}

function announce(userId: string | null) {
  listeners.forEach((listener) => {
    try {
      listener(userId);
    } catch {
      /* a listener must never break the change it hears about */
    }
  });
}

/** Forget every cached session, e.g. after a company is blocked or a role changes. */
export function clearAuthCache() {
  userCache.clear();
  announce(null);
}

/** Forget one user's sessions in every workspace. */
export function evictAuthUser(userId: string) {
  for (const key of userCache.keys()) {
    if (key.startsWith(`${userId}:`)) userCache.delete(key);
  }
  announce(userId);
}
