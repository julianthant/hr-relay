import { lstatSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rebuildRuntimeIsolation } from "../config/runtime-isolation.js";
import { fixedLayoutUnfinished, readFixedLayoutIntent } from "../../storage/maintenance/fixed-layout.js";
import { WorkerPoolError, WORKER_EXIT_OBSERVATION_TIMEOUT_MS, WORKER_GRACEFUL_STOP_TIMEOUT_MS, WORKER_SIGTERM_TIMEOUT_MS } from "../../runtime/workers/worker-pool.js";
import { WORKER_EXIT_SETTLEMENT_TIMEOUT_MS } from "../../runtime/workers/worker-pool-settlement.js";

export const WORKER_ORPHAN_EXIT_MS = WORKER_GRACEFUL_STOP_TIMEOUT_MS;

export function workerExitCustodyUnproved(error: unknown, depth = 0): boolean {
  if (depth > 8 || typeof error !== "object" || error === null) return false;
  if (error instanceof WorkerPoolError && (error.code === "WORKER_EXIT_UNOBSERVED" || error.code === "WORKER_EXIT_SETTLEMENT_FAILED")) return true;
  const nested: unknown[] = [...(error instanceof AggregateError ? error.errors as unknown[] : []), ..."cause" in error ? [error.cause] : []];
  return nested.some(inner => workerExitCustodyUnproved(inner, depth + 1));
}

export const SHUTDOWN_BACKUP_WAIT_MS = 600_000;
export const BACKEND_STOP_MS = WORKER_GRACEFUL_STOP_TIMEOUT_MS + WORKER_SIGTERM_TIMEOUT_MS
  + WORKER_EXIT_OBSERVATION_TIMEOUT_MS + WORKER_EXIT_SETTLEMENT_TIMEOUT_MS + SHUTDOWN_BACKUP_WAIT_MS;
export const LAUNCHER_STOP_MS = BACKEND_STOP_MS + WORKER_EXIT_OBSERVATION_TIMEOUT_MS;
export const STOP_TIMEOUT_EXIT = 124;
export const INCOMPLETE_STOP_NOTICE = "The last stop did not finish.";
export const STOP_NOTICE_FAILURE = "Relay could not clear the stop notice.";
export const STOP_RECORD_FAILURE = "Relay could not save the stop notice.";
export const STOP_CHECK_FAILURE = "Relay could not check the last stop.";

export function stopMarker(workspace: string): string {
  return join(workspace, rebuildRuntimeIsolation.stateRoot, "stop-incomplete");
}

export function noteWorkspaceStop(workspace: string, write: (message: string) => void): string | undefined {
  try {
    if (!lstatSync(join(workspace, ".tracker", "control", "installation.json"), { throwIfNoEntry: false })?.isFile()) return;
    if (fixedLayoutUnfinished(readFixedLayoutIntent(workspace)?.phase ?? "absent")) return;
  } catch {
    write(STOP_RECORD_FAILURE);
    return;
  }
  return noteIncompleteStop(stopMarker(workspace), write);
}

export function noteIncompleteStop(path: string, write: (message: string) => void): string | undefined {
  try {
    writeFileSync(path, "", { flag: "wx", mode: 0o600 });
    return path;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) write(STOP_RECORD_FAILURE);
  }
}

export function clearStopMarker(path: string, write: (message: string) => void): void {
  try { unlinkSync(path); }
  catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) write(STOP_NOTICE_FAILURE);
  }
}

export function reportIncompleteStop(path: string, write: (message: string) => void): void {
  try {
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return;
  } catch {
    write(STOP_CHECK_FAILURE);
    return;
  }
  write(INCOMPLETE_STOP_NOTICE);
  clearStopMarker(path, write);
}
