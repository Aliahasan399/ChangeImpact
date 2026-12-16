-- CreateTable
CREATE TABLE "audit_events" (
    "id" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "workspaceId" TEXT,
    "tokenId" TEXT,
    "actor" TEXT,
    "subjectId" TEXT,
    "data" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "audit_events_event_createdAt_idx" ON "audit_events"("event", "createdAt");

-- CreateIndex
CREATE INDEX "audit_events_createdAt_idx" ON "audit_events"("createdAt");
