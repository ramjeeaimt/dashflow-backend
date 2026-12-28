-- Channel metadata and per-user favorites. Existing conversations stay active.
ALTER TABLE chat_channels ADD COLUMN IF NOT EXISTS topic varchar(255) NULL;
ALTER TABLE chat_channels ADD COLUMN IF NOT EXISTS "isArchived" boolean NOT NULL DEFAULT false;
ALTER TABLE chat_channel_members ADD COLUMN IF NOT EXISTS "isStarred" boolean NOT NULL DEFAULT false;
