CREATE TABLE IF NOT EXISTS connector_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId" uuid NOT NULL,
  "createdByUserId" uuid NULL,
  name varchar(120) NOT NULL,
  prefix varchar(24) NOT NULL,
  "tokenHash" varchar(128) NOT NULL UNIQUE,
  permissions text NOT NULL,
  "isActive" boolean NOT NULL DEFAULT true,
  "expiresAt" timestamp NULL,
  "lastUsedAt" timestamp NULL,
  "createdAt" timestamp NOT NULL DEFAULT now(),
  "updatedAt" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "IDX_connector_tokens_companyId" ON connector_tokens ("companyId");
