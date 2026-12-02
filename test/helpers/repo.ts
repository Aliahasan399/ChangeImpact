import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export async function createTempRepo(
  files: Record<string, string | Uint8Array>,
): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "changeimpact-test-"));
  for (const [relativePath, content] of Object.entries(files)) {
    const absolutePath = path.join(
      root,
      ...relativePath.split("/").filter(Boolean),
    );
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, content);
  }
  return root;
}

export async function removeTempRepo(root: string): Promise<void> {
  await rm(root, { recursive: true, force: true });
}

export function fixturePath(name: string): string {
  return path.resolve(process.cwd(), "fixtures", name);
}

export function jsonFile(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
