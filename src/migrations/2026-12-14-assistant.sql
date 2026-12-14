CREATE TABLE IF NOT EXISTS assistant_usage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "userId" varchar NOT NULL,
  "companyId" varchar,
  period varchar NOT NULL,
  "tokensUsed" integer NOT NULL DEFAULT 0,
  "updatedAt" timestamp NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS assistant_usage_user_period
  ON assistant_usage ("userId", period);

CREATE TABLE IF NOT EXISTS assistant_reminder (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "userId" varchar NOT NULL,
  "companyId" varchar,
  title varchar NOT NULL,
  note text,
  "remindAt" timestamp,
  "createdAt" timestamp NOT NULL DEFAULT now()
);
