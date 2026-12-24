import { deterministicUuid } from "../lifecycle/support.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import type { RunDetailQueryDeps } from "./run-detail-types.js";

import type { RunLogScanEntry } from "./run-logs.js";

interface RunLogSnapshot {
  readonly id: string;
  readonly entries: readonly RunLogScanEntry[];
}

export interface RunNoteScanCache {
  start(runId: string, scan: () => readonly RunLogScanEntry[], attempt: number): RunLogSnapshot;
  resume(runId: string, snapshotId: string, attempt: number): RunLogSnapshot;
}

export const LOGS_PAGE_SIZE = 200;

type Held = { runId: string; attempt: number; length: number; snapshot?: RunLogSnapshot };

function snapshotIdOf(runId: string, attempt: number, entries: readonly RunLogScanEntry[]) {
  return sha256Hex(
    `hrauto:run-log-snapshot:v1\0${runId}\0${String(attempt)}\0${entries.map((entry) => `${logIdOf(entry)}\0${entry.line.text}`).join("\n")}`,
  );
}

function recoverPrefix(held: Held, id: string, snapshots: Map<string, Held>): RunLogSnapshot | undefined {
  for (const candidate of snapshots.values()) {
    if (candidate.runId !== held.runId || candidate.attempt !== held.attempt) continue;
    if (candidate.snapshot === undefined || candidate.length < held.length) continue;
    const entries = candidate.snapshot.entries.slice(0, held.length);
    if (snapshotIdOf(held.runId, held.attempt, entries) === id) return Object.freeze({ id, entries: Object.freeze(entries) });
  }
  return undefined;
}

export function createRunNoteScanCache(): RunNoteScanCache {
  const snapshots = new Map<string, Held>();
  return Object.freeze({
    start(runId: string, scan: () => readonly RunLogScanEntry[], attempt: number): RunLogSnapshot {
      const entries = scan();
      const id = snapshotIdOf(runId, attempt, entries);
      const snapshot = Object.freeze({ id, entries: Object.freeze([...entries]) });
      snapshots.delete(id);
      const previous = [...snapshots.values()].filter(held => held.runId === runId && held.snapshot !== undefined);
      const oldest = previous[0];
      if (previous.length >= 2 && oldest.snapshot !== undefined) {
        if (oldest.length > LOGS_PAGE_SIZE) delete oldest.snapshot;
        else snapshots.delete(oldest.snapshot.id);
      }
      snapshots.set(id, { runId, attempt, length: entries.length, snapshot });
      const expired = snapshots.size > 128 ? snapshots.keys().next().value : undefined;
      if (expired !== undefined) snapshots.delete(expired);
      return snapshot;
    },
    resume(runId: string, snapshotId: string, attempt: number): RunLogSnapshot {
      const held = snapshots.get(snapshotId);
      if (held !== undefined && held.runId !== runId) {
        throw new Error(`log snapshot ${snapshotId} belongs to run ${held.runId}, not requested run ${runId}`);
      }
      if (held !== undefined && held.attempt !== attempt) {
        throw new Error(`log snapshot ${snapshotId} for run ${runId} is unavailable or expired; restart from the first page`);
      }
      const snapshot = held === undefined ? undefined : held.snapshot ?? recoverPrefix(held, snapshotId, snapshots);
      if (snapshot === undefined) {
        throw new Error(`log snapshot ${snapshotId} for run ${runId} is unavailable or expired; restart from the first page`);
      }
      return snapshot;
    },
  });
}

const defaultLogSnapshots = new WeakMap<RunDetailQueryDeps, RunNoteScanCache>();

export function logSnapshotsFor(deps: RunDetailQueryDeps, provided?: RunNoteScanCache): RunNoteScanCache {
  if (provided !== undefined) return provided;
  const held = defaultLogSnapshots.get(deps);
  if (held !== undefined) return held;
  const created = createRunNoteScanCache();
  defaultLogSnapshots.set(deps, created);
  return created;
}

export function logIdOf(entry: Pick<RunLogScanEntry, "line">): string {
  return logIdAt(entry.line);
}

export const logIdAt = (line: { file: { path: string }; lineNumber: number }) =>
  deterministicUuid(`log:${line.file.path}:${String(line.lineNumber)}`);
