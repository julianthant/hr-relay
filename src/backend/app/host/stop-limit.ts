import { lstatSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { WORKER_EXIT_OBSERVATION_TIMEOUT_MS, WORKER_GRACEFUL_STOP_TIMEOUT_MS, WORKER_SIGTERM_TIMEOUT_MS } from "../../runtime/workers/worker-pool.js";
import { WORKER_EXIT_SETTLEMENT_TIMEOUT_MS } from "../../runtime/workers/worker-pool-settlement.js";

export const SHUTDOWN_BACKUP_WAIT_MS = 600_000;
export const BACKEND_STOP_MS = WORKER_GRACEFUL_STOP_TIMEOUT_MS + WORKER_SIGTERM_TIMEOUT_MS
  + WORKER_EXIT_OBSERVATION_TIMEOUT_MS + WORKER_EXIT_SETTLEMENT_TIMEOUT_MS + SHUTDOWN_BACKUP_WAIT_MS;
export const LAUNCHER_STOP_MS = BACKEND_STOP_MS + WORKER_EXIT_OBSERVATION_TIMEOUT_MS;
export const STOP_TIMEOUT_EXIT = 124;

export function noteIncompleteStop(path: string, write: (message: string) => void): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) write("Relay could not record the unfinished stop.\n");
  }
}

export function reportIncompleteStop(path: string, write: (message: string) => void): void {
  const marker = lstatSync(path, { throwIfNoEntry: false });
  if (marker === undefined) return;
  if (!marker.isFile() || marker.size !== 0 || marker.nlink !== 1) throw new Error("Invalid unfinished stop record.");
  write("The last stop did not finish.\n");
  unlinkSync(path);
}
