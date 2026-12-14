-- Remembers who was last rung for a task, and when, so a repeating alarm
-- does not double-send and can be stopped when the task is finished.
ALTER TABLE "task" ADD COLUMN IF NOT EXISTS "lastReminderAt" timestamp;
ALTER TABLE "task" ADD COLUMN IF NOT EXISTS "reminderUserId" character varying;
CREATE INDEX IF NOT EXISTS "IDX_task_reminderUserId" ON "task" ("reminderUserId");
