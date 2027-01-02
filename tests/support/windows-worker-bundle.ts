import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type * as BackendEntry from "../../src/backend/app/host/backend-entry.js";

const BUNDLED_WORKERS = new Set(["backup-inspection-worker", "windows-query-worker", "log-writer-thread", "witness-write-worker", "storage-doctor-worker"]);

export async function prepareWindowsWorkerBundle(): Promise<string | undefined> {
  if (process.platform !== "win32" || process.env.RELAY_TEST_WORKER_BUNDLE !== undefined) return undefined;
  const { buildBackend } = await import("../../scripts/build/backend.js");
  const dist = resolve(import.meta.dirname, "../../dist");
  mkdirSync(dist, { recursive: true });
  const outdir = mkdtempSync(join(dist, "windows-test-workers-"));
  const id = await buildBackend(outdir);
  process.env.RELAY_TEST_WORKER_BUNDLE = join(outdir, id);
  return outdir;
}

export function removeWindowsWorkerBundle(outdir: string): void {
  rmSync(outdir, { recursive: true, force: true, maxRetries: 5 });
  delete process.env.RELAY_TEST_WORKER_BUNDLE;
}

export async function bundledWorkerEntry(importOriginal: <T>() => Promise<T>): Promise<typeof BackendEntry> {
  const real = await importOriginal<typeof BackendEntry>();
  const generation = process.env.RELAY_TEST_WORKER_BUNDLE;
  if (process.platform !== "win32") return real;
  if (generation === undefined) throw new Error("windows-test-worker-bundle-missing");
  return {
    ...real,
    backendEntry(module: string | URL) {
      const source = real.backendEntry(module);
      const name = basename(fileURLToPath(source)).replace(/\.ts$/u, "");
      return BUNDLED_WORKERS.has(name) ? pathToFileURL(join(generation, `${name}.js`)) : source;
    },
  };
}
