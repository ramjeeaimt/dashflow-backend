-- Group 6 (platform): no-login document links can expire.
-- Safe to run more than once. Old rows keep NULL: the server then uses
-- sentAt + DOCUMENT_LINK_DAYS (default 30 days; 0 = links never expire).
ALTER TABLE "document_deliveries" ADD COLUMN IF NOT EXISTS "expiresAt" timestamptz NULL;
