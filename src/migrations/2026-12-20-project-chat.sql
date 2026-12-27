-- Team chat per project: text plus shared files (images, videos, documents).
CREATE TABLE IF NOT EXISTS "project_message" (
  "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
  "projectId" character varying NOT NULL,
  "companyId" character varying NOT NULL,
  "senderUserId" character varying NOT NULL,
  "senderEmployeeId" character varying,
  "senderName" character varying NOT NULL,
  "text" text,
  "attachments" text,
  "createdAt" TIMESTAMP NOT NULL DEFAULT now(),
  "deletedAt" timestamp,
  CONSTRAINT "PK_project_message_id" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "IDX_project_message_project_created"
  ON "project_message" ("projectId", "createdAt");
