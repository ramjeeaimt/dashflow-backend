-- Document branding packs: multiple logo + signature sets per company.
-- The active pack syncs to company.logo / company.payslipSignature so all
-- documents that bind company_logo / company_signature stay on brand.
-- Idempotent and non-destructive.

BEGIN;

CREATE TABLE IF NOT EXISTS "document_brands" (
  "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
  "companyId" uuid,
  "name" character varying(120) NOT NULL,
  "logo" text,
  "signature" text,
  "isActive" boolean NOT NULL DEFAULT false,
  "createdById" character varying,
  "createdByName" character varying,
  "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  CONSTRAINT "PK_document_brands" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "IDX_document_brands_companyId" ON "document_brands" ("companyId");

COMMIT;
