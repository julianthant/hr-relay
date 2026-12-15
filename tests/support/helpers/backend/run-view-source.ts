import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import type { ChangeEntry } from "../../../../src/backend/storage/sqlite/authority-change-log.js";
import type { RunRecord } from "../../../../src/models/run/record.js";

export function runViewSource(rows: RunRecord[]) {
  let observe: ((table: string) => void) | undefined;
  function readTable(table: ChangeEntry["table"]) {
    if (!observe) throw new Error("fixture-authority-read-outside-render");
    observe(table);
  }
  function observeReads<T>(record: (table: string) => void, read: () => T) {
    if (observe) throw new Error("fixture-observation-nested");
    observe = record;
    try { return read(); } finally { observe = undefined; }
  }
  const entries: ChangeEntry[] = [];
  const gates: string[] = [], checkpoints: string[] = [];
  const empty = () => [];
  const list = { listByRun: empty };
  const database = {
    withAuthorityReadSnapshot: (read: () => unknown) => read(),
    getMeta: () => ({ authorityGeneration: 1 }),
    changes: { observeReads, capturedChangeKey: () => ({ changeLogSeq: entries.length, schemaCookie: 1 }), readChangePage: (seq: number) => entries.slice(seq) },
    dashboard: { readApplicationActivity: empty },
    authority: {
      runs: { listPage: () => rows, get: (id: string) => rows.find(row => row.envelope.runId === id),
        admission: () => ({ state: "open" }), quitAdmission: () => undefined },
      runtimeConfig: { get: () => undefined }, artifactOutbox: { listPending: empty },
      notifications: { listByActor: empty }, notificationHealth: { get: () => undefined },
      workerPools: { list: empty }, workerSlots: { list: empty }, runSessions: { list: empty },
      writeIntents: { ...list, get: () => undefined }, evidenceReceipts: list, failures: list, runStateFacts: { list: empty },
      runResults: { get: () => undefined }, dependencies: { listByParentRun: empty, groups: empty },
      gateResults: { listByRun: () => [...gates] }, runCheckpoints: { listByItem: () => [...checkpoints] },
    },
  } as unknown as AuthorityDatabase;
  return { database, readTable, gates, checkpoints, entries };
}
