-- Subscriptions and platform admin.
-- Adds the plan columns (in case they were never created in production), the
-- payment/request history columns, and gives every company without an end date
-- a 15-day trial starting now. Safe to run more than once.
BEGIN;

ALTER TABLE "company" ADD COLUMN IF NOT EXISTS "plan" varchar NOT NULL DEFAULT 'trial';
ALTER TABLE "company" ADD COLUMN IF NOT EXISTS "trialEndsAt" timestamptz NULL;
ALTER TABLE "company" ADD COLUMN IF NOT EXISTS "subscriptionEndsAt" timestamptz NULL;
ALTER TABLE "company" ADD COLUMN IF NOT EXISTS "planNote" text NULL;
ALTER TABLE "company" ADD COLUMN IF NOT EXISTS "planHistory" jsonb NULL DEFAULT '[]';
ALTER TABLE "company" ADD COLUMN IF NOT EXISTS "planRequest" jsonb NULL;
ALTER TABLE "company" ADD COLUMN IF NOT EXISTS "status" varchar NOT NULL DEFAULT 'active';
ALTER TABLE "company" ADD COLUMN IF NOT EXISTS "isDeleted" boolean NOT NULL DEFAULT false;

UPDATE "company" SET "planHistory" = '[]' WHERE "planHistory" IS NULL;

UPDATE "company"
   SET "trialEndsAt" = now() + interval '15 days'
 WHERE COALESCE("plan", 'trial') = 'trial' AND "trialEndsAt" IS NULL;

COMMIT;

-- Before turning enforcement on, check who would become read-only today
-- (ended more than 3 days ago). Activate packages for paying customers first:
--   SELECT name, plan, "trialEndsAt", "subscriptionEndsAt" FROM "company"
--    WHERE NOT "isDeleted"
--      AND COALESCE(CASE WHEN plan = 'trial' THEN "trialEndsAt" ELSE "subscriptionEndsAt" END, now() + interval '1 day')
--          < now() - interval '3 days';
