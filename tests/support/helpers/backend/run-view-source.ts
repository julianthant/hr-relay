import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import type { ChangeEntry } from "../../../../src/backend/storage/sqlite/authority-change-log.js";
import type { RunRecord } from "../../../../src/models/run/record.js";

export function runViewSource(rows: RunRecord[]) {
  const entries: ChangeEntry[] = [];
  const gates: string[] = [], checkpoints: string[] = [];
  const empty = () => [];
  const list = { listByRun: empty };
  const database = {
    withAuthorityReadSnapshot: (read: () => unknown) => read(),
    getMeta: () => ({ authorityGeneration: 1 }),
    changes: { capturedChangeKey: () => ({ changeLogSeq: entries.length, schemaCookie: 1 }), readChangePage: (seq: number) => entries.slice(seq) },
    dashboard: { readApplicationActivity: empty },
    authority: {
      runs: { listPage: () => rows, get: (id: string) => rows.find(row => row.envelope.runId === id) },
      notifications: { listByActor: empty }, notificationHealth: { get: () => undefined },
      workerPools: { list: empty }, workerSlots: { list: empty }, runSessions: { list: empty },
      writeIntents: list, evidenceReceipts: list, failures: list, runStateFacts: { list: empty },
      runResults: { get: () => undefined }, dependencies: { listByParentRun: empty },
      gateResults: { listByRun: () => [...gates] }, runCheckpoints: { listByItem: () => [...checkpoints] },
    },
  } as unknown as AuthorityDatabase;
  return { database, gates, checkpoints, entries };
}
