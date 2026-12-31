-- Invoices: line items, tax, currency, due date and a real status
-- (draft -> sent -> paid, or cancelled), plus when each step happened.
-- Old rows: "amount" was the price before 18% GST, so it becomes the subtotal,
-- the tax is filled in at 18% and "amount" becomes the grand total (only rows
-- with no subtotal yet, so running this twice changes nothing more).
-- Old statuses Pending / Paid / Cancelled become sent / paid / cancelled.
-- Idempotent; deletes nothing.

ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "items" jsonb;
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "subtotal" numeric(12,2);
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "taxRate" numeric(5,2);
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "taxAmount" numeric(12,2);
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "taxType" varchar(20);
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "currency" varchar(3);
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "clientGstNumber" varchar;
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "dueDate" date;
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "sentAt" timestamptz;
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "paidAt" timestamptz;
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "cancelledAt" timestamptz;
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "statusNote" text;

-- Room for larger totals (was numeric(10,2)); widening never loses data.
ALTER TABLE "invoices" ALTER COLUMN "amount" TYPE numeric(12,2);

-- Old invoices: amount was before tax (the email asked for +18%).
UPDATE "invoices"
   SET "subtotal"  = "amount",
       "taxRate"   = 18,
       "taxAmount" = round("amount" * 0.18, 2),
       "taxType"   = 'cgst_sgst',
       "currency"  = COALESCE("currency", 'INR'),
       "amount"    = round("amount" * 1.18, 2)
 WHERE "subtotal" IS NULL;

UPDATE "invoices" SET "status" = 'sent',      "sentAt" = COALESCE("sentAt", "issuedAt") WHERE "status" = 'Pending';
UPDATE "invoices" SET "status" = 'paid',      "paidAt" = COALESCE("paidAt", "issuedAt") WHERE "status" = 'Paid';
UPDATE "invoices" SET "status" = 'cancelled', "cancelledAt" = COALESCE("cancelledAt", "issuedAt") WHERE "status" = 'Cancelled';

-- Payment terms were 7 days from the date of issue.
UPDATE "invoices" SET "dueDate" = ("issuedAt" + interval '7 days')::date WHERE "dueDate" IS NULL;

ALTER TABLE "invoices" ALTER COLUMN "status" SET DEFAULT 'draft';

CREATE INDEX IF NOT EXISTS "IDX_invoices_company_status" ON "invoices" ("companyId", "status");
