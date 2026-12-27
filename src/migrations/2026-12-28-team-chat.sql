CREATE TABLE IF NOT EXISTS chat_channels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "companyId" uuid NOT NULL,
  name varchar(120) NOT NULL,
  description varchar(255) NULL,
  type varchar(20) NOT NULL DEFAULT 'public',
  "createdByUserId" uuid NULL,
  "dmKey" varchar(120) NULL,
  "createdAt" timestamp NOT NULL DEFAULT now(),
  "updatedAt" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "IDX_chat_channels_companyId" ON chat_channels ("companyId");
CREATE INDEX IF NOT EXISTS "IDX_chat_channels_dmKey" ON chat_channels ("dmKey");

CREATE TABLE IF NOT EXISTS chat_channel_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "channelId" uuid NOT NULL,
  "userId" uuid NOT NULL,
  role varchar(20) NOT NULL DEFAULT 'member',
  "lastReadAt" timestamp NULL,
  "joinedAt" timestamp NOT NULL DEFAULT now(),
  UNIQUE ("channelId", "userId")
);
CREATE INDEX IF NOT EXISTS "IDX_chat_channel_members_channelId" ON chat_channel_members ("channelId");
CREATE INDEX IF NOT EXISTS "IDX_chat_channel_members_userId" ON chat_channel_members ("userId");

CREATE TABLE IF NOT EXISTS chat_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "channelId" uuid NOT NULL,
  "companyId" uuid NOT NULL,
  "senderUserId" uuid NOT NULL,
  "senderName" varchar(120) NOT NULL,
  "senderAvatar" varchar(500) NULL,
  "parentId" uuid NULL,
  content text NOT NULL,
  attachments text NULL,
  reactions text NULL,
  "isPinned" boolean NOT NULL DEFAULT false,
  "isEdited" boolean NOT NULL DEFAULT false,
  "isDeleted" boolean NOT NULL DEFAULT false,
  "createdAt" timestamp NOT NULL DEFAULT now(),
  "updatedAt" timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "IDX_chat_messages_channelId" ON chat_messages ("channelId");
CREATE INDEX IF NOT EXISTS "IDX_chat_messages_companyId" ON chat_messages ("companyId");
CREATE INDEX IF NOT EXISTS "IDX_chat_messages_parentId" ON chat_messages ("parentId");
