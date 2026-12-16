-- CreateTable
CREATE TABLE "server_meta" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "workspaceId" TEXT NOT NULL,
    "cursorKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "server_meta_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "token_records" (
    "tokenId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "secretHash" TEXT NOT NULL,
    "scopes" TEXT[],
    "label" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "token_records_pkey" PRIMARY KEY ("tokenId")
);

-- CreateTable
CREATE TABLE "repository_records" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "canonicalPath" TEXT NOT NULL,
    "canonicalKey" TEXT NOT NULL,
    "gitRepositoryId" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "repository_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "analysis_runs" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "apiRepositoryId" TEXT NOT NULL,
    "gitRepositoryId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "base" TEXT NOT NULL,
    "head" TEXT,
    "worktree" BOOLEAN NOT NULL,
    "comparison" TEXT NOT NULL,
    "includeUntracked" BOOLEAN NOT NULL,
    "requestHash" TEXT NOT NULL,
    "idempotencyKeyHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "analysisId" TEXT,
    "errorCode" TEXT,
    "partial" BOOLEAN,
    "summary" JSONB,
    "effectiveScanConfig" JSONB,
    "nextEventSeq" INTEGER NOT NULL DEFAULT 1,
    "fenceToken" INTEGER NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "claimedBy" TEXT,
    "leaseExpiresAt" TIMESTAMP(3),
    "cancelRequestedAt" TIMESTAMP(3),
    "deadLetterAt" TIMESTAMP(3),

    CONSTRAINT "analysis_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "run_events" (
    "id" BIGSERIAL NOT NULL,
    "runId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "type" TEXT NOT NULL,
    "timestamp" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "stage" TEXT,
    "stageIndex" INTEGER,
    "stageCount" INTEGER,
    "code" TEXT,

    CONSTRAINT "run_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "artifact_records" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "byteLength" INTEGER NOT NULL,
    "schemaVersion" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "artifact_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "github_deliveries" (
    "deliveryId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "installationId" INTEGER,
    "repositoryId" INTEGER NOT NULL,
    "pullNumber" INTEGER NOT NULL,
    "action" TEXT NOT NULL,
    "draft" BOOLEAN NOT NULL,
    "baseSha" TEXT NOT NULL,
    "headSha" TEXT NOT NULL,
    "baseRepositoryId" INTEGER NOT NULL,
    "headRepositoryId" INTEGER,
    "state" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastErrorCode" TEXT,
    "runId" TEXT,
    "semanticKey" TEXT,
    "effectiveConfig" JSONB,
    "outcome" JSONB,
    "checkRunId" INTEGER,
    "commentId" INTEGER,
    "publishedAt" TIMESTAMP(3),
    "publishAttempts" INTEGER NOT NULL DEFAULT 0,
    "annotationsSent" INTEGER NOT NULL DEFAULT 0,
    "claimedBy" TEXT,
    "leaseExpiresAt" TIMESTAMP(3),
    "fenceToken" INTEGER NOT NULL DEFAULT 0,
    "nextRetryAt" TIMESTAMP(3),
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "github_deliveries_pkey" PRIMARY KEY ("deliveryId")
);

-- CreateTable
CREATE TABLE "github_bindings" (
    "workspaceId" TEXT NOT NULL,
    "githubRepositoryId" INTEGER NOT NULL,
    "apiRepositoryId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "github_bindings_pkey" PRIMARY KEY ("workspaceId","githubRepositoryId")
);

-- CreateIndex
CREATE UNIQUE INDEX "server_meta_workspaceId_key" ON "server_meta"("workspaceId");

-- CreateIndex
CREATE INDEX "token_records_workspaceId_idx" ON "token_records"("workspaceId");

-- CreateIndex
CREATE INDEX "repository_records_workspaceId_idx" ON "repository_records"("workspaceId");

-- CreateIndex
CREATE UNIQUE INDEX "repository_records_workspaceId_canonicalKey_key" ON "repository_records"("workspaceId", "canonicalKey");

-- CreateIndex
CREATE UNIQUE INDEX "repository_records_workspaceId_id_key" ON "repository_records"("workspaceId", "id");

-- CreateIndex
CREATE INDEX "analysis_runs_workspaceId_createdAt_id_idx" ON "analysis_runs"("workspaceId", "createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "analysis_runs_workspaceId_status_idx" ON "analysis_runs"("workspaceId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "analysis_runs_workspaceId_idempotencyKeyHash_key" ON "analysis_runs"("workspaceId", "idempotencyKeyHash");

-- CreateIndex
CREATE INDEX "run_events_runId_seq_idx" ON "run_events"("runId", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "run_events_runId_seq_key" ON "run_events"("runId", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "artifact_records_runId_kind_key" ON "artifact_records"("runId", "kind");

-- CreateIndex
CREATE INDEX "github_deliveries_state_receivedAt_idx" ON "github_deliveries"("state", "receivedAt");

-- CreateIndex
CREATE INDEX "github_deliveries_workspaceId_repositoryId_pullNumber_idx" ON "github_deliveries"("workspaceId", "repositoryId", "pullNumber");

-- AddForeignKey
ALTER TABLE "analysis_runs" ADD CONSTRAINT "analysis_runs_workspaceId_apiRepositoryId_fkey" FOREIGN KEY ("workspaceId", "apiRepositoryId") REFERENCES "repository_records"("workspaceId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "run_events" ADD CONSTRAINT "run_events_runId_fkey" FOREIGN KEY ("runId") REFERENCES "analysis_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "artifact_records" ADD CONSTRAINT "artifact_records_runId_fkey" FOREIGN KEY ("runId") REFERENCES "analysis_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
