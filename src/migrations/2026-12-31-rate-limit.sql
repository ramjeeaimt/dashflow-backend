-- Shared counts for the sign-in rate limit (RateLimitGuard), so every server
-- copy sees the same numbers. One row per key (route + IP, or route + email)
-- per fixed window. Until this runs, each server counts in its own memory.
CREATE TABLE IF NOT EXISTS rate_limit_hit (
  key text NOT NULL,
  window_start timestamptz NOT NULL,
  count int NOT NULL DEFAULT 1,
  PRIMARY KEY (key, window_start)
);

-- The guard deletes windows older than one hour now and then.
CREATE INDEX IF NOT EXISTS rate_limit_hit_window_start
  ON rate_limit_hit (window_start);
