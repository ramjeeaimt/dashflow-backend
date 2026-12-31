-- Attendance fixes (31 Dec 2026). Idempotent: safe to re-run.

-- 1. Office geofence per company (was one hard-coded Lucknow point for everyone).
--    All empty = the company has no office location, so check-in is not geofenced.
ALTER TABLE "company" ADD COLUMN IF NOT EXISTS "officeLatitude" double precision;
ALTER TABLE "company" ADD COLUMN IF NOT EXISTS "officeLongitude" double precision;
ALTER TABLE "company" ADD COLUMN IF NOT EXISTS "officeRadiusMeters" integer;

-- To keep the old behaviour for the company whose office is the old hard-coded point,
-- set it by hand (replace the id):
-- UPDATE "company" SET "officeLatitude" = 26.8604635, "officeLongitude" = 81.0199275, "officeRadiusMeters" = 350
--   WHERE "id" = '<company-id>';

-- 2. One attendance row per person per day (stops the double check-in race).
--    Created only when there are no duplicates yet, so this file never fails on old data.
--    If duplicates exist it prints a NOTICE and skips: clean them up, then run this file again.
--    Find them with:
--      SELECT "employeeId", "date", COUNT(*) FROM "attendance" GROUP BY 1, 2 HAVING COUNT(*) > 1;
DO $$
DECLARE dup_count integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'UQ_attendance_employee_date') THEN
    SELECT COUNT(*) INTO dup_count FROM (
      SELECT 1 FROM "attendance" GROUP BY "employeeId", "date" HAVING COUNT(*) > 1
    ) d;
    IF dup_count = 0 THEN
      CREATE UNIQUE INDEX "UQ_attendance_employee_date" ON "attendance" ("employeeId", "date");
    ELSE
      RAISE NOTICE 'UQ_attendance_employee_date NOT created: % (employeeId, date) pairs have more than one row. Remove the extra rows and re-run.', dup_count;
    END IF;
  END IF;
END $$;
