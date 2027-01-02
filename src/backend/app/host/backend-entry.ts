import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

declare const RELAY_BACKEND_BUNDLE: true | undefined;
export const BACKEND_BUNDLE = typeof RELAY_BACKEND_BUNDLE !== "undefined";
declare const RELAY_BUNDLE_ROOT: string | undefined;
export const BACKEND_BUNDLE_ROOT = typeof RELAY_BUNDLE_ROOT === "undefined" ? undefined : RELAY_BUNDLE_ROOT;

export const BACKEND_ENTRIES = Object.freeze({
  "windows-query-worker": "src/backend/storage/maintenance/windows-query-worker.ts",
  "windows-worker-job": "src/backend/app/host/windows-worker-job.ts",
  "secure-env-bootstrap": "scripts/dev/secure-env-bootstrap.ts",
  "relay": "scripts/dev/relay.ts",
  "relay-backend": "scripts/dev/relay-backend.ts",
  "profile-settings-processes": "src/backend/app/composition/dashboard/profile-settings-processes.ts",
  "read-lane-entry": "src/backend/app/composition/dashboard/read-lane-entry.ts",
  "dashboard-read-lane": "src/backend/storage/sqlite/dashboard-read-lane.ts",
  "backup-inspection-worker": "src/backend/storage/sqlite/backup-inspection-worker.ts",
  "storage-doctor-worker": "src/backend/storage/sqlite/storage-doctor-worker.ts",
  "witness-write-worker": "src/backend/storage/sqlite/witness-write-worker.ts",
  "log-writer-thread": "src/backend/storage/events/log-writer-thread.ts",
} as const);
type EntryName = keyof typeof BACKEND_ENTRIES;

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..", "..");
export const BACKEND_BUILD_DIR = join(REPO_ROOT, "dist", "backend");

function isEntryName(name: string): name is EntryName { return Object.hasOwn(BACKEND_ENTRIES, name); }

export function backendEntry(module: string | URL): URL {
  const source = fileURLToPath(module).replace(/\.[jt]s$/u, "");
  const name = basename(source);
  if (!isEntryName(name) || resolve(REPO_ROOT, BACKEND_ENTRIES[name]).replace(/\.ts$/u, "") !== source) {
    throw new Error(`relay-backend-entry-unregistered: ${source}`);
  }
  return pathToFileURL(BACKEND_BUNDLE_ROOT !== undefined ? join(BACKEND_BUNDLE_ROOT, `${name}.js`) : resolve(REPO_ROOT, BACKEND_ENTRIES[name]));
}

export function isBackendEntrypoint(module: string): boolean {
  const started = process.argv[1];
  return started !== undefined && pathToFileURL(started).href === backendEntry(module).href;
}

function sourceLoader(parentExecArgv: readonly string[]): string {
  const flag = parentExecArgv.indexOf("--import");
  const named = flag === -1 ? undefined : parentExecArgv[flag + 1];
  return named?.startsWith("file:") === true ? named : import.meta.resolve("tsx");
}

export function workerExecArgv(parentExecArgv: readonly string[] = process.execArgv): string[] {
  const conditions: string[] = [];
  for (let index = 0; index < parentExecArgv.length; index++) {
    const argument = parentExecArgv[index];
    if (argument.startsWith("--conditions=")) conditions.push(argument);
    else if ((argument === "--conditions" || argument === "-C") && index + 1 < parentExecArgv.length) conditions.push(`--conditions=${parentExecArgv[++index]}`);
  }
  return BACKEND_BUNDLE ? conditions : [...conditions, "--import", sourceLoader(parentExecArgv)];
}
