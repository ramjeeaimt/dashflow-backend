-- Device biometric sign-in. Stores which phone enrolled Face ID or a
-- fingerprint, plus a hash of the phone's secret. Never stores the biometric.
CREATE TABLE IF NOT EXISTS "biometric_credential" (
  "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
  "userId" character varying NOT NULL,
  "deviceId" character varying NOT NULL,
  "biometricType" character varying NOT NULL,
  "platform" character varying NOT NULL,
  "secretHash" character varying NOT NULL,
  "lastUsedAt" TIMESTAMPTZ,
  "revokedAt" TIMESTAMPTZ,
  "createdAt" TIMESTAMP NOT NULL DEFAULT now(),
  "updatedAt" TIMESTAMP NOT NULL DEFAULT now(),
  CONSTRAINT "PK_biometric_credential_id" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "IDX_biometric_credential_user_device"
  ON "biometric_credential" ("userId", "deviceId");
