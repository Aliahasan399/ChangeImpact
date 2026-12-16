-- DropIndex
DROP INDEX "outbox_events_aggregateType_aggregateId_jobKind_key";

-- CreateTable
CREATE TABLE "publication_claims" (
    "workspaceId" TEXT NOT NULL,
    "repositoryId" INTEGER NOT NULL,
    "pullNumber" INTEGER NOT NULL,
    "claimedBy" TEXT NOT NULL,
    "leaseExpiresAt" TIMESTAMP(3) NOT NULL,
    "fenceToken" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "publication_claims_pkey" PRIMARY KEY ("workspaceId","repositoryId","pullNumber")
);

-- CreateIndex
CREATE INDEX "outbox_events_aggregateType_aggregateId_jobKind_idx" ON "outbox_events"("aggregateType", "aggregateId", "jobKind");
