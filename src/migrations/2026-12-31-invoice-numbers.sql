-- Invoices: per-company running numbers.
-- Adds "companyId" and "sequenceNo" to invoices, fills "companyId" from the
-- invoice's client, and adds a unique index on ("companyId", "invoiceNumber").
-- New invoices are numbered INV-<year>-00001, 00002 ... per company (ClientsService).
-- Idempotent and non-destructive: it deletes nothing. Old "DIF-INV-xxxxxx"
-- numbers can repeat; if any repeat inside one company the unique index is NOT
-- created and a NOTICE says so. Fix those rows by hand, then run this again.

ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "companyId" uuid;
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "sequenceNo" integer;

-- Old invoices take the company of their client (client.companyId is text).
UPDATE "invoices" i
   SET "companyId" = c."companyId"::uuid
  FROM "clients" c
 WHERE i."clientId" = c."id"
   AND i."companyId" IS NULL
   AND c."companyId" ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

CREATE INDEX IF NOT EXISTS "IDX_invoices_companyId" ON "invoices" ("companyId");

DO $$
DECLARE
  dup_count integer;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'UQ_invoices_company_number') THEN
    RAISE NOTICE 'UQ_invoices_company_number already exists, nothing to do.';
    RETURN;
  END IF;

  SELECT count(*) INTO dup_count FROM (
    SELECT 1 FROM "invoices"
     WHERE "companyId" IS NOT NULL
     GROUP BY "companyId", "invoiceNumber"
    HAVING count(*) > 1
  ) d;

  IF dup_count > 0 THEN
    RAISE NOTICE 'Skipped: % invoice numbers repeat inside one company. Fix them, then run this again.', dup_count;
  ELSE
    CREATE UNIQUE INDEX "UQ_invoices_company_number" ON "invoices" ("companyId", "invoiceNumber");
    RAISE NOTICE 'Created UQ_invoices_company_number.';
  END IF;
END $$;

-- To see repeated numbers:
--   SELECT "companyId", "invoiceNumber", count(*) FROM "invoices"
--    WHERE "companyId" IS NOT NULL GROUP BY 1, 2 HAVING count(*) > 1;
