import { deterministicUuid } from "../lifecycle/support.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import type { RunDetailQueryDeps } from "./run-detail-types.js";

import type { RunLogScanEntry } from "./run-logs.js";

interface RunLogSnapshot {
  readonly id: string;
  readonly entries: readonly RunLogScanEntry[];
}

export interface RunNoteScanCache {
  start(runId: string, scan: () => readonly RunLogScanEntry[]): RunLogSnapshot;
  resume(runId: string, snapshotId: string): RunLogSnapshot;
}

export function createRunNoteScanCache(): RunNoteScanCache {
  const snapshots = new Map<string, Readonly<{ runId: string; snapshot: RunLogSnapshot }>>();
  const hold = (runId: string, entries: readonly RunLogScanEntry[]): RunLogSnapshot => {
    const id = sha256Hex(
      `hrauto:run-log-snapshot:v1\0${runId}\0${entries.map((entry) => `${logIdOf(entry)}\0${entry.line.text}`).join("\n")}`,
    );
    const snapshot = Object.freeze({ id, entries: Object.freeze([...entries]) });
    snapshots.delete(id);
    const previous = [...snapshots.values()].filter(held => held.runId === runId);
    if (previous.length >= 2) snapshots.delete(previous[0].snapshot.id);
    snapshots.set(id, Object.freeze({ runId, snapshot }));
    const oldest = snapshots.size > 128 ? snapshots.keys().next().value : undefined;
    if (oldest !== undefined) snapshots.delete(oldest);
    return snapshot;
  };
  return Object.freeze({
    start(runId: string, scan: () => readonly RunLogScanEntry[]): RunLogSnapshot {
      return hold(runId, scan());
    },
    resume(runId: string, snapshotId: string): RunLogSnapshot {
      const held = snapshots.get(snapshotId);
      if (held === undefined) {
        throw new Error(`log snapshot ${snapshotId} for run ${runId} is unavailable or expired; restart from the first page`);
      }
      if (held.runId !== runId) {
        throw new Error(`log snapshot ${snapshotId} belongs to run ${held.runId}, not requested run ${runId}`);
      }
      return held.snapshot;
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
