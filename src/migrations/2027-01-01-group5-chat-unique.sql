-- Team chat: no duplicate DMs, and no duplicate messages when the phone resends.
-- Idempotent and non-destructive. If duplicate DMs already exist the DM index
-- is NOT created and a NOTICE says so (query below to find them).

ALTER TABLE "chat_messages" ADD COLUMN IF NOT EXISTS "clientMessageId" varchar(64);

CREATE UNIQUE INDEX IF NOT EXISTS "UQ_chat_messages_client_id"
  ON "chat_messages" ("channelId", "senderUserId", "clientMessageId")
  WHERE "clientMessageId" IS NOT NULL;

DO $$
DECLARE
  dup_count integer;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'UQ_chat_channels_company_dmkey') THEN
    RAISE NOTICE 'UQ_chat_channels_company_dmkey already exists, nothing to do.';
    RETURN;
  END IF;

  SELECT count(*) INTO dup_count FROM (
    SELECT 1 FROM "chat_channels"
     WHERE "dmKey" IS NOT NULL
     GROUP BY "companyId", "dmKey"
    HAVING count(*) > 1
  ) d;

  IF dup_count > 0 THEN
    RAISE NOTICE 'Skipped: % pairs have more than one DM. Merge or delete the extra ones, then run this again.', dup_count;
  ELSE
    CREATE UNIQUE INDEX "UQ_chat_channels_company_dmkey"
      ON "chat_channels" ("companyId", "dmKey")
      WHERE "dmKey" IS NOT NULL;
    RAISE NOTICE 'Created UQ_chat_channels_company_dmkey.';
  END IF;
END $$;

-- To see duplicate DMs:
--   SELECT "companyId", "dmKey", array_agg("id" ORDER BY "createdAt") FROM "chat_channels"
--    WHERE "dmKey" IS NOT NULL GROUP BY "companyId", "dmKey" HAVING count(*) > 1;
