-- CreateEnum
CREATE TYPE "SchemeStatus" AS ENUM ('DRAFT_FILED', 'WITHDRAWN', 'NFO_OPEN', 'NFO_CLOSED', 'ACTIVE', 'INACTIVE', 'MERGED', 'WOUND_UP', 'MATURED');

-- CreateEnum
CREATE TYPE "ProductClass" AS ENUM ('MUTUAL_FUND', 'SIF');

-- CreateEnum
CREATE TYPE "DocumentType" AS ENUM ('SID', 'KIM', 'SAI', 'FACTSHEET', 'ADDENDUM');

-- CreateEnum
CREATE TYPE "DocumentSource" AS ENUM ('SEBI', 'AMFI', 'AMC');

-- CreateEnum
CREATE TYPE "LinkHealth" AS ENUM ('UNVERIFIED', 'OK', 'MOVED', 'SUSPECT', 'BROKEN');

-- CreateTable
CREATE TABLE "Amc" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "sourceKey" TEXT NOT NULL,

    CONSTRAINT "Amc_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AmcAlias" (
    "amcId" UUID NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "AmcAlias_pkey" PRIMARY KEY ("amcId","name")
);

-- CreateTable
CREATE TABLE "Scheme" (
    "id" UUID NOT NULL,
    "amcId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "category" TEXT,
    "productClass" "ProductClass" NOT NULL DEFAULT 'MUTUAL_FUND',
    "status" "SchemeStatus" NOT NULL,
    "nfoOpen" DATE,
    "nfoClose" DATE,
    "maturity" DATE,
    "successorId" UUID,
    "parentId" UUID,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Scheme_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SchemeAlias" (
    "schemeId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "evidence" TEXT,

    CONSTRAINT "SchemeAlias_pkey" PRIMARY KEY ("schemeId","name")
);

-- CreateTable
CREATE TABLE "Plan" (
    "id" UUID NOT NULL,
    "schemeId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "planType" TEXT,
    "option" TEXT,
    "lastNavDate" DATE,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "Plan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExternalIdentifier" (
    "system" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "planId" UUID NOT NULL,

    CONSTRAINT "ExternalIdentifier_pkey" PRIMARY KEY ("system","value")
);

-- CreateTable
CREATE TABLE "StatusHistory" (
    "id" UUID NOT NULL,
    "schemeId" UUID NOT NULL,
    "previous" "SchemeStatus",
    "current" "SchemeStatus" NOT NULL,
    "evidenceUrl" TEXT NOT NULL,
    "effectiveOn" DATE NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StatusHistory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AttributeHistory" (
    "id" UUID NOT NULL,
    "schemeId" UUID NOT NULL,
    "field" TEXT NOT NULL,
    "previous" TEXT,
    "current" TEXT,
    "evidenceUrl" TEXT NOT NULL,
    "effectiveOn" DATE NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AttributeHistory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Document" (
    "id" UUID NOT NULL,
    "naturalKey" TEXT NOT NULL,
    "amcId" UUID NOT NULL,
    "type" "DocumentType" NOT NULL,
    "draft" BOOLEAN NOT NULL DEFAULT false,
    "period" DATE,
    "variant" TEXT,
    "baseId" UUID,

    CONSTRAINT "Document_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SourcePage" (
    "id" UUID NOT NULL,
    "url" TEXT NOT NULL,
    "hash" TEXT NOT NULL,
    "body" BYTEA NOT NULL,
    "fetchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SourcePage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DocumentVersion" (
    "id" UUID NOT NULL,
    "documentId" UUID NOT NULL,
    "source" "DocumentSource" NOT NULL,
    "url" TEXT NOT NULL,
    "revisionKey" TEXT NOT NULL,
    "contentHash" TEXT,
    "documentDate" DATE,
    "effectiveDate" DATE,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastVerifiedAt" TIMESTAMP(3),
    "health" "LinkHealth" NOT NULL DEFAULT 'UNVERIFIED',
    "sourcePageId" UUID NOT NULL,

    CONSTRAINT "DocumentVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DocumentScheme" (
    "documentId" UUID NOT NULL,
    "schemeId" UUID NOT NULL,
    "evidence" TEXT NOT NULL,

    CONSTRAINT "DocumentScheme_pkey" PRIMARY KEY ("documentId","schemeId")
);

-- CreateTable
CREATE TABLE "ReviewItem" (
    "id" UUID NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "ReviewItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Amc_sourceKey_key" ON "Amc"("sourceKey");

-- CreateIndex
CREATE INDEX "Scheme_amcId_status_idx" ON "Scheme"("amcId", "status");

-- CreateIndex
CREATE INDEX "Scheme_category_idx" ON "Scheme"("category");

-- CreateIndex
CREATE INDEX "Scheme_successorId_idx" ON "Scheme"("successorId");

-- CreateIndex
CREATE INDEX "Scheme_parentId_idx" ON "Scheme"("parentId");

-- CreateIndex
CREATE INDEX "Plan_schemeId_idx" ON "Plan"("schemeId");

-- CreateIndex
CREATE INDEX "ExternalIdentifier_planId_idx" ON "ExternalIdentifier"("planId");

-- CreateIndex
CREATE INDEX "StatusHistory_schemeId_effectiveOn_idx" ON "StatusHistory"("schemeId", "effectiveOn");

-- CreateIndex
CREATE INDEX "AttributeHistory_schemeId_effectiveOn_idx" ON "AttributeHistory"("schemeId", "effectiveOn");

-- CreateIndex
CREATE UNIQUE INDEX "Document_naturalKey_key" ON "Document"("naturalKey");

-- CreateIndex
CREATE INDEX "Document_amcId_type_period_idx" ON "Document"("amcId", "type", "period");

-- CreateIndex
CREATE INDEX "Document_baseId_idx" ON "Document"("baseId");

-- CreateIndex
CREATE UNIQUE INDEX "SourcePage_url_hash_key" ON "SourcePage"("url", "hash");

-- CreateIndex
CREATE INDEX "DocumentVersion_documentId_firstSeenAt_idx" ON "DocumentVersion"("documentId", "firstSeenAt");

-- CreateIndex
CREATE INDEX "DocumentVersion_sourcePageId_idx" ON "DocumentVersion"("sourcePageId");

-- CreateIndex
CREATE UNIQUE INDEX "DocumentVersion_documentId_source_url_revisionKey_key" ON "DocumentVersion"("documentId", "source", "url", "revisionKey");

-- CreateIndex
CREATE INDEX "DocumentScheme_schemeId_idx" ON "DocumentScheme"("schemeId");

-- CreateIndex
CREATE UNIQUE INDEX "ReviewItem_fingerprint_key" ON "ReviewItem"("fingerprint");

-- AddForeignKey
ALTER TABLE "AmcAlias" ADD CONSTRAINT "AmcAlias_amcId_fkey" FOREIGN KEY ("amcId") REFERENCES "Amc"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Scheme" ADD CONSTRAINT "Scheme_amcId_fkey" FOREIGN KEY ("amcId") REFERENCES "Amc"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Scheme" ADD CONSTRAINT "Scheme_successorId_fkey" FOREIGN KEY ("successorId") REFERENCES "Scheme"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Scheme" ADD CONSTRAINT "Scheme_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "Scheme"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SchemeAlias" ADD CONSTRAINT "SchemeAlias_schemeId_fkey" FOREIGN KEY ("schemeId") REFERENCES "Scheme"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Plan" ADD CONSTRAINT "Plan_schemeId_fkey" FOREIGN KEY ("schemeId") REFERENCES "Scheme"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExternalIdentifier" ADD CONSTRAINT "ExternalIdentifier_planId_fkey" FOREIGN KEY ("planId") REFERENCES "Plan"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StatusHistory" ADD CONSTRAINT "StatusHistory_schemeId_fkey" FOREIGN KEY ("schemeId") REFERENCES "Scheme"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AttributeHistory" ADD CONSTRAINT "AttributeHistory_schemeId_fkey" FOREIGN KEY ("schemeId") REFERENCES "Scheme"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Document" ADD CONSTRAINT "Document_amcId_fkey" FOREIGN KEY ("amcId") REFERENCES "Amc"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Document" ADD CONSTRAINT "Document_baseId_fkey" FOREIGN KEY ("baseId") REFERENCES "Document"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DocumentVersion" ADD CONSTRAINT "DocumentVersion_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "Document"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DocumentVersion" ADD CONSTRAINT "DocumentVersion_sourcePageId_fkey" FOREIGN KEY ("sourcePageId") REFERENCES "SourcePage"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DocumentScheme" ADD CONSTRAINT "DocumentScheme_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "Document"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DocumentScheme" ADD CONSTRAINT "DocumentScheme_schemeId_fkey" FOREIGN KEY ("schemeId") REFERENCES "Scheme"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

