#!/usr/bin/env node
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  OutboxRelay,
  PostgresServerStore,
  createRedisConnection,
} from "@changeimpact/postgres-store";
import {
  FileServerStore,
  type ServerStore,
} from "@changeimpact/server-store";
import { assertDataDirOutsideRepositories, buildApp } from "./app.js";
import { loadApiConfig } from "./config.js";
import type { GitHubDispatcher } from "./github-dispatcher.js";

export { buildApp, assertDataDirOutsideRepositories } from "./app.js";
export { loadApiConfig, ApiConfigError, type ApiConfig } from "./config.js";
export {
  AnalysisService,
  type SubmitAnalysisInput,
} from "./analysis-service.js";
export {
  GitHubDispatcher,
  type GitHubDispatcherOptions,
} from "./github-dispatcher.js";

export async function main(): Promise<number> {
  let config;
  try {
    config = loadApiConfig();
  } catch (error) {
    process.stderr.write(
      `Error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 2;
  }
  const loopbackHosts = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
  if (!loopbackHosts.has(config.host)) {
    process.stderr.write(
      `${JSON.stringify({ event: "server.network_warning", host: config.host, message: "Non-loopback bind without TLS is unsafe for bearer tokens." })}\n`,
    );
  }
  const store: ServerStore =
    config.storage === "postgres"
      ? new PostgresServerStore({
          connectionString: config.databaseUrl ?? "",
          dataDir: config.dataDir,
        })
      : new FileServerStore(config.dataDir);
  try {
    const meta = await store.init();
    // File-mode containment only (ADR-035 A4): the Postgres adapter has
    // no metadata files to keep out of registered repositories.
    if (config.storage !== "postgres") {
      await assertDataDirOutsideRepositories(store, config.dataDir);
    }
    const recovered = await store.recoverInterruptedRuns(meta.workspaceId);
    const githubRecovered = await store.recoverGitHubDeliveries();
    if (githubRecovered.recovered > 0 || githubRecovered.pruned > 0) {
      process.stdout.write(
        `${JSON.stringify({ event: "github.recovered", recovered: githubRecovered.recovered, pruned: githubRecovered.pruned })}\n`,
      );
    }
    if (recovered.recovered > 0 || recovered.corrupt > 0) {
      process.stdout.write(
        `${JSON.stringify({
          event: "server.recovered",
          recovered: recovered.recovered,
          corrupt: recovered.corrupt,
        })}\n`,
      );
    }
  } catch (error) {
    process.stderr.write(
      `Error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    if (config.storage === "postgres") {
      await (store as PostgresServerStore).close().catch(() => undefined);
    }
    return 2;
  }
  let relay: OutboxRelay | undefined;
  try {
    const app = buildApp({ store, config });
    const shutdown = async (): Promise<void> => {
      await relay?.stop().catch(() => undefined);
      await app.close();
      if (config.storage === "postgres") {
        await (store as PostgresServerStore).close();
      }
    };
    const dispatcher = (
      app as unknown as { githubDispatcher?: GitHubDispatcher }
    ).githubDispatcher;
    if (config.storage === "postgres") {
      // Queue mode (ADR-035 A1/R-D): the API relays outbox rows to
      // BullMQ; execution and GitHub dispatch happen in the worker.
      relay = new OutboxRelay(
        store as PostgresServerStore,
        createRedisConnection(
          config.redisUrl ?? "redis://127.0.0.1:6379",
        ),
        {
          onError: (error: unknown) => {
            process.stderr.write(
              `${JSON.stringify({ event: "outbox.relay_error", errorName: error instanceof Error ? error.name : "unknown" })}\n`,
            );
          },
        },
      );
      relay.start();
    } else {
      dispatcher?.start();
    }
    process.once("SIGTERM", () => {
      void shutdown();
    });
    process.once("SIGINT", () => {
      void shutdown();
    });
    await app.listen({ host: config.host, port: config.port });
  } catch (error) {
    // Never leak the PG pool on build/listen failure (LOW-7 review).
    await relay?.stop().catch(() => undefined);
    if (config.storage === "postgres") {
      await (store as PostgresServerStore).close().catch(() => undefined);
    }
    throw error;
  }
  process.stdout.write(
    `${JSON.stringify({ event: "server.listening", host: config.host, port: config.port })}\n`,
  );
  return 0;
}

const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(invokedPath)).href
) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(
        `Error: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 2;
    });
}
