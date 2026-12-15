import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Deterministic e2e roots (wiped by global setup each run). */
export const E2E_ROOT = path.join(os.tmpdir(), "changeimpact-e2e");
export const E2E_DATA_DIR = path.join(E2E_ROOT, "server-data");
export const E2E_REPO_DIR = path.join(E2E_ROOT, "repo");
export const E2E_SEED_FILE = path.join(E2E_ROOT, "seed.json");
export const API_BASE = "http://127.0.0.1:3100";
export const WEB_BASE = "http://127.0.0.1:3000";

export interface E2eSeed {
  adminToken: string;
  readerToken: string;
  apiRepositoryId: string;
  gitRepositoryId: string;
  seededRunId: string;
  firstFindingId: string;
  baseRef: string;
  headRef: string;
}

export async function readSeed(): Promise<E2eSeed> {
  const text = await fs.readFile(E2E_SEED_FILE, "utf8");
  return JSON.parse(text) as E2eSeed;
}
