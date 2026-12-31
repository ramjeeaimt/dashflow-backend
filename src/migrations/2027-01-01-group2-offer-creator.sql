-- Group 2 (people and HR), 1 Jan 2027. Safe to run twice.
-- Who drafted a job offer, so the same person cannot approve it.
ALTER TABLE job_offers ADD COLUMN IF NOT EXISTS "createdById" uuid;
