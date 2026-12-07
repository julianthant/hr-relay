/** Where every Relay process and worker thread loads from: the prebuilt bundle in production, the TypeScript source through tsx in development. */
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// scripts/build/backend.ts defines this as true; a source run leaves it undeclared.
declare const RELAY_BACKEND_BUNDLE: true | undefined;
export const BACKEND_BUNDLE = typeof RELAY_BACKEND_BUNDLE !== "undefined";
// Each bundle declares the published generation folder whose entries it starts, so a running Relay stays on the generation it was started from.
declare const RELAY_BUNDLE_ROOT: string | undefined;
export const BACKEND_BUNDLE_ROOT = typeof RELAY_BUNDLE_ROOT === "undefined" ? undefined : RELAY_BUNDLE_ROOT;

/** Every module a process or thread starts on, by its built file name. */
export const BACKEND_ENTRIES = Object.freeze({
  "secure-env-bootstrap": "scripts/dev/secure-env-bootstrap.ts",
  "relay": "scripts/dev/relay.ts",
  "relay-backend": "scripts/dev/relay-backend.ts",
  "profile-settings-processes": "src/backend/app/composition/dashboard/profile-settings-processes.ts",
  "read-lane-entry": "src/backend/app/composition/dashboard/read-lane-entry.ts",
  "dashboard-read-lane": "src/backend/storage/sqlite/dashboard-read-lane.ts",
  "backup-inspection-worker": "src/backend/storage/sqlite/backup-inspection-worker.ts",
  "storage-doctor-worker": "src/backend/storage/sqlite/storage-doctor-worker.ts",
  "log-writer-thread": "src/backend/storage/events/log-writer-thread.ts",
} as const);
type EntryName = keyof typeof BACKEND_ENTRIES;

const REPO_ROOT = resolve(import.meta.dirname, "..", "..", "..", "..");
export const BACKEND_BUILD_DIR = join(REPO_ROOT, "dist", "backend");

function isEntryName(name: string): name is EntryName { return Object.hasOwn(BACKEND_ENTRIES, name); }

/** The file to start for an entry module, given its source URL (`import.meta.url`, or a sibling `.js` URL). */
export function backendEntry(module: string | URL): URL {
  const source = fileURLToPath(module).replace(/\.[jt]s$/u, "");
  const name = basename(source);
  if (!isEntryName(name) || resolve(REPO_ROOT, BACKEND_ENTRIES[name]).replace(/\.ts$/u, "") !== source) {
    throw new Error(`relay-backend-entry-unregistered: ${source}`);
  }
  return pathToFileURL(BACKEND_BUNDLE_ROOT !== undefined ? join(BACKEND_BUNDLE_ROOT, `${name}.js`) : resolve(REPO_ROOT, BACKEND_ENTRIES[name]));
}

/** Whether this process was started on the given entry module. */
export function isBackendEntrypoint(module: string): boolean {
  const started = process.argv[1];
  return started !== undefined && pathToFileURL(started).href === backendEntry(module).href;
}

/** Node arguments for a child process or thread: the parent's export conditions, plus the tsx loader by absolute URL for a source run (a test runner's fork has none to inherit, and a bare `tsx` would resolve from a changed cwd). */
export function workerExecArgv(parentExecArgv: readonly string[] = process.execArgv): string[] {
  const conditions: string[] = [];
  for (let index = 0; index < parentExecArgv.length; index++) {
    const argument = parentExecArgv[index];
    if (argument.startsWith("--conditions=")) conditions.push(argument);
    else if ((argument === "--conditions" || argument === "-C") && index + 1 < parentExecArgv.length) conditions.push(`--conditions=${parentExecArgv[++index]}`);
  }
  return BACKEND_BUNDLE ? conditions : [...conditions, "--import", import.meta.resolve("tsx")];
}
