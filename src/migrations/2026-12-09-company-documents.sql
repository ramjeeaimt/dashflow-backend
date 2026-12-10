-- Documents: designed letters, certificates, policies and proposals,
-- the copies sent to people, and policy acknowledgements.
-- Idempotent and non-destructive (CREATE ... IF NOT EXISTS). Safe to re-run.
-- Dev databases get these tables from TypeORM synchronize; run this in production.

CREATE TABLE IF NOT EXISTS "company_documents" (
  "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
  "companyId" character varying,
  "title" character varying(200) NOT NULL,
  "category" character varying NOT NULL DEFAULT 'other',
  "description" text,
  "design" text NOT NULL,
  "isTemplate" boolean NOT NULL DEFAULT false,
  "isPublished" boolean NOT NULL DEFAULT false,
  "publishedAt" TIMESTAMP WITH TIME ZONE,
  "requireAcknowledgement" boolean NOT NULL DEFAULT false,
  "createdById" character varying,
  "createdByName" character varying,
  "updatedByName" character varying,
  "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  CONSTRAINT "PK_company_documents" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "IDX_company_documents_companyId" ON "company_documents" ("companyId");

CREATE TABLE IF NOT EXISTS "document_deliveries" (
  "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
  "companyId" character varying,
  "documentId" uuid,
  "title" character varying(200) NOT NULL,
  "category" character varying NOT NULL DEFAULT 'other',
  "design" text NOT NULL,
  "variables" text,
  "recipientType" character varying NOT NULL DEFAULT 'employee',
  "employeeId" uuid,
  "userId" uuid,
  "clientId" uuid,
  "recipientName" character varying NOT NULL,
  "recipientEmail" character varying,
  "subject" character varying,
  "message" text,
  "accessToken" character varying(64) NOT NULL,
  "requireAcknowledgement" boolean NOT NULL DEFAULT false,
  "emailed" boolean NOT NULL DEFAULT false,
  "emailError" text,
  "sentById" character varying,
  "sentByName" character varying,
  "sentAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  "viewedAt" TIMESTAMP WITH TIME ZONE,
  "acknowledgedAt" TIMESTAMP WITH TIME ZONE,
  "revokedAt" TIMESTAMP WITH TIME ZONE,
  CONSTRAINT "PK_document_deliveries" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "IDX_document_deliveries_companyId" ON "document_deliveries" ("companyId");
CREATE INDEX IF NOT EXISTS "IDX_document_deliveries_documentId" ON "document_deliveries" ("documentId");
CREATE INDEX IF NOT EXISTS "IDX_document_deliveries_userId" ON "document_deliveries" ("userId");
CREATE UNIQUE INDEX IF NOT EXISTS "IDX_document_deliveries_accessToken" ON "document_deliveries" ("accessToken");

CREATE TABLE IF NOT EXISTS "document_acknowledgements" (
  "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
  "documentId" uuid NOT NULL,
  "companyId" character varying,
  "userId" uuid NOT NULL,
  "employeeId" uuid,
  "name" character varying,
  "acknowledgedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  CONSTRAINT "PK_document_acknowledgements" PRIMARY KEY ("id"),
  CONSTRAINT "UQ_document_ack_user" UNIQUE ("documentId", "userId")
);
CREATE INDEX IF NOT EXISTS "IDX_document_acknowledgements_documentId" ON "document_acknowledgements" ("documentId");
