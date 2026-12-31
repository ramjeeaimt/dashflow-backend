-- Payslip reopen: an admin may move a sent or paid payslip back to draft
-- (POST /finance/payroll/:id/reopen). These columns record who, when, why and
-- the status it had. A reopened draft keeps its loan recoveries and claim links.
-- Idempotent and non-destructive.

ALTER TABLE "payroll" ADD COLUMN IF NOT EXISTS "reopenedAt" TIMESTAMPTZ NULL;
ALTER TABLE "payroll" ADD COLUMN IF NOT EXISTS "reopenedBy" VARCHAR NULL;
ALTER TABLE "payroll" ADD COLUMN IF NOT EXISTS "reopenReason" TEXT NULL;
ALTER TABLE "payroll" ADD COLUMN IF NOT EXISTS "reopenedFromStatus" VARCHAR NULL;
