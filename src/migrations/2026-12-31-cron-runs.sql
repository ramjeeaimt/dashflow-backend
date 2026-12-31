-- One row per daily job per IST day. The daily reminder jobs claim their row
-- before they run, so the VPS @Cron and the Vercel cron URL (or a retry)
-- never send the same birthday, deadline or subscription notice twice.
CREATE TABLE IF NOT EXISTS cron_run (
  job varchar NOT NULL,
  day date NOT NULL,
  "ranAt" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (job, day)
);

-- Assistant reminders: when the reminder push actually went out. Rows with
-- "remindAt" in the past and no "sentAt" are sent by the next minute tick.
ALTER TABLE assistant_reminder ADD COLUMN IF NOT EXISTS "sentAt" timestamp;
CREATE INDEX IF NOT EXISTS assistant_reminder_due
  ON assistant_reminder ("remindAt") WHERE "sentAt" IS NULL;
-- Reminders saved before this change were already pushed once at creation.
UPDATE assistant_reminder SET "sentAt" = "createdAt" WHERE "sentAt" IS NULL AND "remindAt" <= now();
