-- One payslip per employee per month.
-- Adds a unique index on payroll (employeeId, month, year).
-- Idempotent and non-destructive: it deletes nothing. If duplicate payslips
-- already exist, the index is NOT created and a NOTICE says so; clean the
-- duplicates by hand (query below), then run this file again.
-- The app also refuses a second payslip for the same month (FinanceService).

DO $$
DECLARE
  dup_count integer;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'UQ_payroll_employee_month_year') THEN
    RAISE NOTICE 'UQ_payroll_employee_month_year already exists, nothing to do.';
    RETURN;
  END IF;

  SELECT count(*) INTO dup_count FROM (
    SELECT 1 FROM "payroll"
     GROUP BY "employeeId", "month", "year"
    HAVING count(*) > 1
  ) d;

  IF dup_count > 0 THEN
    RAISE NOTICE 'Skipped: % employee-months have more than one payslip. Clean them up, then run this again.', dup_count;
  ELSE
    CREATE UNIQUE INDEX "UQ_payroll_employee_month_year"
      ON "payroll" ("employeeId", "month", "year");
    RAISE NOTICE 'Created UQ_payroll_employee_month_year.';
  END IF;
END $$;

-- To see the duplicates (keep the sent/paid one, or the newest draft):
--   SELECT "employeeId", "month", "year", array_agg("id" || ' ' || "status" ORDER BY "updatedAt" DESC)
--     FROM "payroll" GROUP BY "employeeId", "month", "year" HAVING count(*) > 1;
