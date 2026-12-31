-- Per-person mute for a chat channel: muted members keep the unread count but
-- get no toast, sound or phone push (except when they are @mentioned).
ALTER TABLE chat_channel_members ADD COLUMN IF NOT EXISTS "isMuted" boolean NOT NULL DEFAULT false;
