-- Mid-day outings ("Going Out" -> "I'm Back") for attendance.
-- Idempotent and non-destructive (ADD ... IF NOT EXISTS / CREATE TABLE IF NOT EXISTS). Safe to re-run.

-- 1. Day-level totals on the existing attendance table -------------------
ALTER TABLE "attendance" ADD COLUMN IF NOT EXISTS "personalAwayMinutes" integer NOT NULL DEFAULT 0;
ALTER TABLE "attendance" ADD COLUMN IF NOT EXISTS "officialAwayMinutes" integer NOT NULL DEFAULT 0;
ALTER TABLE "attendance" ADD COLUMN IF NOT EXISTS "isOut" boolean NOT NULL DEFAULT false;

-- 2. One row per outing ---------------------------------------------------
CREATE TABLE IF NOT EXISTS "attendance_outings" (
  "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
  "attendanceId" character varying NOT NULL,
  "employeeId" character varying NOT NULL,
  "reason" character varying NOT NULL,
  "isOfficial" boolean NOT NULL DEFAULT false,
  "description" text,
  "outTime" time NOT NULL,
  "inTime" time,
  "durationMinutes" integer,
  "outLatitude" double precision,
  "outLongitude" double precision,
  "inLatitude" double precision,
  "inLongitude" double precision,
  "closedByCheckout" boolean NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMP NOT NULL DEFAULT now(),
  CONSTRAINT "PK_attendance_outings" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "IDX_attendance_outings_attendanceId" ON "attendance_outings" ("attendanceId");
CREATE INDEX IF NOT EXISTS "IDX_attendance_outings_employeeId" ON "attendance_outings" ("employeeId");
