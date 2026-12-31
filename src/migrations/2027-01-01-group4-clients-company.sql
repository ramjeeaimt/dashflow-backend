-- Clients with no company were visible to (and editable by) every company.
-- The server now shows a client only inside its own company. This fills the
-- company for old clients from their invoices, then from their projects.
-- Clients still without a company after this are hidden from everyone except
-- platform admins; the query at the bottom lists them so they can be fixed by hand.
-- Idempotent; deletes nothing.

UPDATE "clients" c
   SET "companyId" = i."companyId"::text
  FROM (
    SELECT DISTINCT ON ("clientId") "clientId", "companyId"
      FROM "invoices"
     WHERE "clientId" IS NOT NULL AND "companyId" IS NOT NULL
     ORDER BY "clientId", "issuedAt" DESC
  ) i
 WHERE c."id" = i."clientId"
   AND (c."companyId" IS NULL OR c."companyId" = '');

DO $$
BEGIN
  IF to_regclass('public.project') IS NULL THEN
    RAISE NOTICE 'No "project" table, skipped the project step.';
    RETURN;
  END IF;
  UPDATE "clients" c
     SET "companyId" = p."companyId"::text
    FROM (
      SELECT DISTINCT ON ("clientId") "clientId", "companyId"
        FROM "project"
       WHERE "clientId" IS NOT NULL AND "companyId" IS NOT NULL
       ORDER BY "clientId", "createdAt" DESC
    ) p
   WHERE c."id"::text = p."clientId"::text
     AND (c."companyId" IS NULL OR c."companyId" = '');
END $$;

CREATE INDEX IF NOT EXISTS "IDX_clients_companyId" ON "clients" ("companyId");

-- Clients still without a company:
--   SELECT "id", "name", "email" FROM "clients" WHERE "companyId" IS NULL OR "companyId" = '';
