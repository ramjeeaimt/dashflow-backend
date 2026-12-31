-- Group 1 (login, users, access). Safe to run more than once.

-- 1. "Admin role" flag on roles. Holders are admins of the role's company,
--    whatever the role is called. Roles named Admin keep working without it.
ALTER TABLE role ADD COLUMN IF NOT EXISTS "isAdmin" boolean NOT NULL DEFAULT false;

-- Existing company roles named admin / administrator get the flag. The
-- reserved global "Super Admin" role is left alone (it means platform admin).
UPDATE role
   SET "isAdmin" = true
 WHERE "isAdmin" = false
   AND "companyId" IS NOT NULL
   AND LOWER(TRIM(name)) IN ('admin', 'administrator', 'super admin');
-- (A company-owned role named "Super Admin" gets the flag too, but the server
-- never honours it on that reserved name.) Global roles never carry it:
UPDATE role SET "isAdmin" = false WHERE "companyId" IS NULL AND "isAdmin" = true;

-- 2. Email change waits for a code sent to the OLD address.
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "pendingEmail" varchar NULL;
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "emailChangeOtp" varchar NULL;
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "emailChangeOtpExpires" timestamptz NULL;

-- 3. Reset codes: count codes sent and failed tries per hour (not per code).
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "resetOtpWindowStart" timestamptz NULL;
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "resetOtpSends" int NOT NULL DEFAULT 0;
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "resetOtpFails" int NOT NULL DEFAULT 0;

-- 4. Audit rows carry the company acted on, so each company's feed shows its
--    own rows (not the actor's main company).
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS "companyId" varchar NULL;
-- Fill old rows from their details where it is there. A row whose details are
-- not valid JSON is skipped, never fails the migration.
DO $$
DECLARE r record; d json;
BEGIN
  FOR r IN SELECT id, details FROM audit_log WHERE "companyId" IS NULL AND details LIKE '{%' LOOP
    BEGIN
      d := r.details::json;
      UPDATE audit_log
         SET "companyId" = COALESCE(d ->> 'companyId', d ->> 'targetCompanyId')
       WHERE id = r.id AND COALESCE(d ->> 'companyId', d ->> 'targetCompanyId') IS NOT NULL;
    EXCEPTION WHEN others THEN
      -- leave this row as it is
    END;
  END LOOP;
END $$;
CREATE INDEX IF NOT EXISTS audit_log_company_created ON audit_log ("companyId", "createdAt");
