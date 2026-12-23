import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";

export const STORE_PREFIX = "relay-bench-seeded-";
export const tmp = () => realpathSync(tmpdir());
export const workerRoot = tmp();
export const seededStores = () => readdirSync(tmp()).filter(name => name.startsWith(STORE_PREFIX)).sort();
export const benchEntry = (name: string) => join(import.meta.dirname, "../../../../scripts/bench", name);

export function useOwnTempRoot() {
  const root = mkdtempSync(join(workerRoot, "seed-"));
  for (const key of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(key, root);
  return () => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  };
}
