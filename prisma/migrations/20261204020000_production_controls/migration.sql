CREATE TABLE "ClientRateWindow" (
    "clientId" UUID NOT NULL,
    "windowStart" TIMESTAMPTZ NOT NULL,
    "count" INTEGER NOT NULL CHECK ("count" > 0),
    CONSTRAINT "ClientRateWindow_pkey" PRIMARY KEY ("clientId", "windowStart"),
    CONSTRAINT "ClientRateWindow_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "ApiClient"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "ClientRateWindow_windowStart_idx" ON "ClientRateWindow"("windowStart");
ALTER TABLE "JobRun" ADD COLUMN "heartbeatAt" TIMESTAMP(3);
CREATE INDEX "JobRun_status_heartbeatAt_idx" ON "JobRun"("status", "heartbeatAt");
ALTER TABLE "DocumentVersion" ADD COLUMN "lastCheckedAt" TIMESTAMP(3),
  ADD COLUMN "lastHashedAt" TIMESTAMP(3), ADD COLUMN "lastObservedAt" TIMESTAMP(3),
  ADD COLUMN "etag" TEXT, ADD COLUMN "lastModified" TEXT;
UPDATE "DocumentVersion" SET "lastObservedAt" = "firstSeenAt",
  "lastHashedAt" = CASE WHEN "contentHash" IS NULL THEN NULL ELSE "lastVerifiedAt" END;
ALTER TABLE "DocumentVersion" ALTER COLUMN "lastObservedAt" SET NOT NULL,
  ALTER COLUMN "lastObservedAt" SET DEFAULT CURRENT_TIMESTAMP;
CREATE INDEX "DocumentVersion_document_link_observed_idx"
  ON "DocumentVersion"("documentId", "source", "url", "lastObservedAt" DESC, "id" DESC);
ALTER TABLE "Document" ADD COLUMN "title" TEXT;
