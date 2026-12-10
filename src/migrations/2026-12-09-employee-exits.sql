-- Employee offboarding: resignation / termination workflow.
-- Idempotent and non-destructive (CREATE ... IF NOT EXISTS). Safe to re-run.
-- Dev databases get this table from TypeORM synchronize; run this in production.

CREATE TABLE IF NOT EXISTS "employee_exits" (
  "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
  "companyId" character varying,
  "employeeId" uuid NOT NULL,
  "type" character varying NOT NULL DEFAULT 'resignation',
  "status" character varying NOT NULL DEFAULT 'requested',
  "reason" text,
  "noticeDate" date NOT NULL,
  "noticePeriodDays" integer NOT NULL DEFAULT 30,
  "requestedLastDay" date,
  "lastWorkingDay" date,
  "checklist" text,
  "exitInterview" text,
  "settlement" text,
  "adminNote" text,
  "initiatedById" character varying,
  "initiatedByName" character varying,
  "decidedById" character varying,
  "decidedByName" character varying,
  "decidedAt" TIMESTAMP WITH TIME ZONE,
  "completedByName" character varying,
  "completedAt" TIMESTAMP WITH TIME ZONE,
  "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  CONSTRAINT "PK_employee_exits" PRIMARY KEY ("id"),
  CONSTRAINT "FK_employee_exits_employee" FOREIGN KEY ("employeeId")
    REFERENCES "employee"("id") ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS "IDX_employee_exits_companyId" ON "employee_exits" ("companyId");
CREATE INDEX IF NOT EXISTS "IDX_employee_exits_employeeId" ON "employee_exits" ("employeeId");
CREATE INDEX IF NOT EXISTS "IDX_employee_exits_status" ON "employee_exits" ("status");
