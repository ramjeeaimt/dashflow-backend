-- Time and attendance fixes (1 Jan 2027). Idempotent: safe to re-run.

-- 1. "Left early" is its own flag, so late / WFH / early check-in days that end
--    before the shift are also marked (status is no longer the only signal).
ALTER TABLE "attendance" ADD COLUMN IF NOT EXISTS "leftEarly" boolean NOT NULL DEFAULT false;

-- Old rows that were marked by status get the flag too.
UPDATE "attendance" SET "leftEarly" = true
  WHERE "status" = 'early_departure' AND "leftEarly" = false;

-- 2. Leave status in one letter case. The code writes PENDING / APPROVED / REJECTED,
--    but the old column default and some older rows were lower case, so those rows
--    were missed by the on-leave and overlap checks.
UPDATE "leave" SET "status" = UPPER("status")
  WHERE "status" IN ('pending', 'approved', 'rejected', 'Pending', 'Approved', 'Rejected');

ALTER TABLE "leave" ALTER COLUMN "status" SET DEFAULT 'PENDING';
