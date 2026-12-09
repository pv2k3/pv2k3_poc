CREATE INDEX "DocumentVersion_registry_history_idx" ON "DocumentVersion"("firstSeenAt" DESC, "id" DESC);
