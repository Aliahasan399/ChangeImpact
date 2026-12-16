# syntax=docker/dockerfile:1.7
# ChangeImpact container images (ADR-035 R-G/A8).
# Multi-stage, minor-pinned Node base, non-root runtime user.
# Targets: api, worker, web, migrate (builder stage with Prisma CLI).
# Base note: node:24.22-bookworm-slim (Debian slim) is used instead of
# node:24-alpine — the alpine Node image failed to exec on the local Docker
# Desktop used for verification; bookworm-slim is equally pinned and supported.

FROM node:24.22-bookworm-slim AS builder
RUN npm install -g pnpm@11.9.0 --no-audit --no-fund
WORKDIR /app
ENV TURBO_TELEMETRY_DISABLED=1 \
    NEXT_TELEMETRY_DISABLED=1 \
    CI=true
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json turbo.json ./
COPY packages ./packages
COPY apps ./apps
COPY integrations ./integrations
RUN pnpm install --frozen-lockfile
RUN pnpm build

# --- Runtime base: built workspace, non-root.
FROM node:24.22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    TURBO_TELEMETRY_DISABLED=1 \
    NEXT_TELEMETRY_DISABLED=1
WORKDIR /app
COPY --from=builder --chown=node:node /app /app
# Artifact root must be writable by the non-root user (named volumes
# inherit this ownership when first created).
RUN mkdir -p /data && chown node:node /data
USER node

# --- API service (Fastify). Serves on 3100 inside the container.
FROM runtime AS api
ENV CHANGEIMPACT_STORAGE=postgres \
    CHANGEIMPACT_SERVER_DATA_DIR=/data \
    CHANGEIMPACT_SERVER_HOST=0.0.0.0 \
    CHANGEIMPACT_SERVER_PORT=3100
EXPOSE 3100
VOLUME ["/data"]
HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3100/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "apps/api/dist/index.js"]

# --- Worker service (BullMQ queues: analysis, github, scanner, retention).
FROM runtime AS worker
ENV CHANGEIMPACT_STORAGE=postgres \
    CHANGEIMPACT_SERVER_DATA_DIR=/data \
    WORKER_HOST=0.0.0.0 \
    WORKER_PORT=9090
EXPOSE 9090
VOLUME ["/data"]
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.WORKER_PORT||'9090')+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "apps/worker/dist/index.js"]

# --- Web dashboard (Next.js). CHANGEIMPACT_API_URL points at the API.
FROM runtime AS web
WORKDIR /app/apps/web
ENV CHANGEIMPACT_API_URL=http://api:3100 \
    HOSTNAME=0.0.0.0
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/login').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "node_modules/next/dist/bin/next", "start", "-H", "0.0.0.0", "-p", "3000"]

# --- One-shot migration task: Prisma CLI + schema + migrations + config.
# Uses the builder stage (dev dependencies included) and never the API image.
FROM builder AS migrate
ENV NODE_ENV=production
USER node
WORKDIR /app/packages/postgres-store
ENTRYPOINT ["node", "node_modules/prisma/build/index.js", "migrate", "deploy"]
