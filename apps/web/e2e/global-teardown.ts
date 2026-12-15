import { promises as fs } from "node:fs";
import { E2E_ROOT } from "./seed.js";

/** Remove the seeded store (live tokens) after the suite finishes. */
export default async function globalTeardown(): Promise<void> {
  await fs.rm(E2E_ROOT, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 200,
  });
}
