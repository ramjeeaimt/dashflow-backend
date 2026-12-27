ALTER TABLE connector_tokens
  ADD COLUMN IF NOT EXISTS "createdByName" varchar(120) NULL,
  ADD COLUMN IF NOT EXISTS "approvalStatus" varchar(24) NOT NULL DEFAULT 'approved',
  ADD COLUMN IF NOT EXISTS "approvedByUserId" uuid NULL,
  ADD COLUMN IF NOT EXISTS "dailyLimit" int NOT NULL DEFAULT 500,
  ADD COLUMN IF NOT EXISTS "todayUsageCount" int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "lastUsageDate" varchar(10) NULL,
  ADD COLUMN IF NOT EXISTS "totalUsageCount" int NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS connector_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId" uuid NOT NULL UNIQUE,
  "allowEmployeeTokens" boolean NOT NULL DEFAULT true,
  "requireAdminApproval" boolean NOT NULL DEFAULT true,
  "defaultDailyLimit" int NOT NULL DEFAULT 500,
  "createdAt" timestamp NOT NULL DEFAULT now(),
  "updatedAt" timestamp NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS connector_audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId" uuid NOT NULL,
  "tokenId" uuid NULL,
  "tokenName" varchar(120) NOT NULL,
  "actorUserId" uuid NULL,
  "actorName" varchar(120) NULL,
  "toolName" varchar(80) NOT NULL,
  summary text NOT NULL,
  status varchar(24) NOT NULL DEFAULT 'success',
  "createdAt" timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS "IDX_connector_audit_logs_companyId" ON connector_audit_logs ("companyId");
CREATE INDEX IF NOT EXISTS "IDX_connector_audit_logs_tokenId" ON connector_audit_logs ("tokenId");
