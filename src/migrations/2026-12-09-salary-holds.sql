-- Salary hold: keep part or all of a payslip back and pay it later
-- (final month after exit, joining security, or a manual hold).
-- Idempotent and non-destructive (ADD COLUMN IF NOT EXISTS). Safe to re-run.

-- 1. Hold details on each payslip -----------------------------------------
ALTER TABLE "payroll" ADD COLUMN IF NOT EXISTS "holdType" character varying;
ALTER TABLE "payroll" ADD COLUMN IF NOT EXISTS "heldAmount" double precision NOT NULL DEFAULT 0;
ALTER TABLE "payroll" ADD COLUMN IF NOT EXISTS "holdReleaseDate" date;
ALTER TABLE "payroll" ADD COLUMN IF NOT EXISTS "holdReleasedOn" date;

-- Payslips already on hold before this change become manual full holds.
UPDATE "payroll"
   SET "holdType" = 'manual', "heldAmount" = "netSalary"
 WHERE "status" = 'hold' AND "holdType" IS NULL;

-- 2. Company policy (all off by default except the 45-day release) ---------
ALTER TABLE "company" ADD COLUMN IF NOT EXISTS "exitHoldMonths" integer NOT NULL DEFAULT 0;
ALTER TABLE "company" ADD COLUMN IF NOT EXISTS "joiningHoldDays" integer NOT NULL DEFAULT 0;
ALTER TABLE "company" ADD COLUMN IF NOT EXISTS "holdReleaseDays" integer NOT NULL DEFAULT 45;
