-- One row per person who got a notification, with their own read and cleared
-- state. GET /notifications/mine reads this instead of scanning
-- notification."recipientIds" with LIKE, and "Mark all read" / "Clear all"
-- now change what the website bell and the phone list show.
CREATE TABLE IF NOT EXISTS notification_recipient (
  "notificationId" uuid NOT NULL REFERENCES notification(id) ON DELETE CASCADE,
  "userId" varchar NOT NULL,
  "companyId" varchar,
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "readAt" timestamptz,
  "clearedAt" timestamptz,
  PRIMARY KEY ("notificationId", "userId")
);

CREATE INDEX IF NOT EXISTS notification_recipient_user_created
  ON notification_recipient ("userId", "createdAt" DESC);

-- Copy the people from existing notifications. Anything older than 7 days
-- starts as read, so the bell does not light up with old history.
INSERT INTO notification_recipient ("notificationId", "userId", "companyId", "createdAt", "readAt")
SELECT n.id, trim(r.uid), n."companyId", n."createdAt",
       CASE WHEN n."createdAt" < now() - interval '7 days' THEN n."createdAt" ELSE NULL END
  FROM notification n
  CROSS JOIN LATERAL unnest(string_to_array(n."recipientIds", ',')) AS r(uid)
 WHERE n."recipientIds" IS NOT NULL
   AND trim(r.uid) <> ''
ON CONFLICT DO NOTHING;
