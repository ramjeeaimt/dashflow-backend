-- Tasks: fold the status words the mobile app writes (PENDING, COMPLETED, ...)
-- onto the web board's four columns: todo, in-progress, review, done.
-- The API also maps these on read and write, so this only tidies old rows.
-- Safe to run more than once.
BEGIN;

UPDATE "task" SET "status" = 'todo'
 WHERE lower(trim("status")) IN ('pending', 'open', 'new', 'to-do', 'to_do');

UPDATE "task" SET "status" = 'in-progress'
 WHERE lower(trim("status")) IN ('in_progress', 'inprogress', 'in progress', 'started', 'ongoing');

UPDATE "task" SET "status" = 'review'
 WHERE lower(trim("status")) IN ('in-review', 'in_review', 'testing');

UPDATE "task" SET "status" = 'done',
       "progress" = 100,
       "completedAt" = COALESCE("completedAt", "updatedAt")
 WHERE lower(trim("status")) IN ('completed', 'complete', 'closed', 'resolved', 'done')
   AND ("status" <> 'done' OR "completedAt" IS NULL OR "progress" <> 100);

-- Anything else unrecognised goes back to the first column instead of vanishing.
UPDATE "task" SET "status" = 'todo'
 WHERE "status" IS NULL OR "status" NOT IN ('todo', 'in-progress', 'review', 'done');

COMMIT;
