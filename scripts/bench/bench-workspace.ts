import { AsyncLocalStorage } from "node:async_hooks";
import { lstatSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, relative, sep } from "node:path";
import { DISPOSABLE_PROFILE_WORKSPACE_ENV, RUNTIME_PROFILE_ENV, WORKER_PROCESS_MECHANIC_KEYS, workerBootstrapEnvironment } from "../../src/models/config/secrets.js";
import { hostPrimaryDisplayEnvironment } from "../../src/models/config/host-display.js";
import { SEEDED_STORE_PREFIX } from "./seeded-store-binding.js";

const active = new AsyncLocalStorage<string>();

export function inBenchWorkspace<T>(workspace: string, run: () => Promise<T>): Promise<T> {
  if (dirname(workspace) !== realpathSync(tmpdir()) || realpathSync(workspace) !== workspace
    || ![SEEDED_STORE_PREFIX, "relay-bench-run-"].some(prefix => basename(workspace).startsWith(prefix))) {
    throw new Error("bench-private-workspace-required");
  }
  return active.run(workspace, run);
}

export function benchPath(path: string): string {
  const workspace = active.getStore();
  if (!workspace) throw new Error("bench-clone-required");
  const local = relative(workspace, path);
  if (isAbsolute(local) || local.split(sep).includes("..") || realpathSync(path) !== path) throw new Error("bench-path-outside-clone");
  const stat = lstatSync(path);
  if (stat.isFile() && stat.nlink !== 1) throw new Error("bench-linked-store-refused");
  return path;
}

export function benchEnvironment(profile = "development") {
  const env: NodeJS.ProcessEnv = { ...hostPrimaryDisplayEnvironment(process.env), [RUNTIME_PROFILE_ENV]: profile };
  for (const key of WORKER_PROCESS_MECHANIC_KEYS) env[key] = process.env[key];
  return workerBootstrapEnvironment(env);
}

function snapshotArgument() {
  const index = process.argv.indexOf("--bench-snapshot", 2);
  if (index < 0) return undefined;
  const [, path] = process.argv.splice(index, 2);
  if (!path || dirname(path) !== realpathSync(tmpdir()) || !basename(path).startsWith("relay-bench-snapshot-")
    || realpathSync(path) !== path) throw new Error("bench-clone-source-refused");
  return path;
}

const entry = process.argv[1];
const command = entry !== undefined && dirname(entry) === import.meta.dirname && !process.send
  && /^(?:profile-clone|seeded-store|dashboard-checkpoint|speed-profile|footprint-bench|idle-three-tab|logs-window|notification-scan|queue-day|read-lanes|run-detail-lane|search-lane|settings-editor)\.[jt]s$/u.test(basename(entry));
const snapshot = command ? snapshotArgument() : undefined;
export function benchSnapshot() {
  if (snapshot === undefined) throw new Error("bench-clone-source-required: --bench-snapshot");
  return snapshot;
}
if (command) {
  delete process.env[DISPOSABLE_PROFILE_WORKSPACE_ENV];
  delete process.env.PORT;
  const index = process.argv.indexOf("--cloned-workspace", 2);
  if (index >= 0 && process.argv.includes("--shape") && !process.argv.includes("--seeded")) {
    const workspace = process.argv[index + 1];
    if (!workspace || dirname(workspace) !== realpathSync(tmpdir()) || !basename(workspace).startsWith("relay-bench-run-")
      || realpathSync(workspace) !== workspace) throw new Error("bench-clone-binding-unproved");
    process.env[DISPOSABLE_PROFILE_WORKSPACE_ENV] = workspace;
  }
}

export function runSeededClone<T>(directory: string, run: (workspace: string, retain: () => void) => Promise<T>) {
  return inBenchWorkspace(directory, async () => {
    let retained = false;
    try { return await run(directory, () => { retained = true; }); }
    finally {
      if (retained) process.stderr.write(`Seeded store retained for closure verification at ${directory}\n`);
      else rmSync(directory, { recursive: true, force: true });
    }
  });
}
