import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import type { ChangeEntry } from "../../../../src/backend/storage/sqlite/authority-change-log.js";
import type { RunRecord } from "../../../../src/models/run/record.js";

export function runViewSource(rows: RunRecord[]) {
  let observe: ((table: string) => void) | undefined;
  function readTable(table: ChangeEntry["table"]) {
    if (!observe) throw new Error("fixture-authority-read-outside-render");
    observe(table);
    return entries.filter(entry => entry.table === table).length;
  }
  function observedEmpty(table: ChangeEntry["table"]) {
    readTable(table);
    return [];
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
        admission: () => { return { state: readTable("commands") ? "draining" : "open" }; }, quitAdmission: () => undefined },
      runtimeConfig: { get: () => undefined }, artifactOutbox: { listPending: empty },
      notificationPublications: { list: empty },
      notifications: { listByActor: () => observedEmpty("notifications") },
      notificationHealth: { get: () => undefined },
      workerPools: { list: empty }, workerSlots: { list: () => readTable("worker_slots") ? [{ state: "retired" }] : [] },
      runSessions: { list: () => readTable("run_batches") ? [{ grouping: "batch" }] : [] },
      writeIntents: { ...list, get: () => undefined }, evidenceReceipts: list, failures: list, runStateFacts: { list: empty },
      runResults: { get: () => undefined }, dependencies: { listByParentRun: empty, groups: empty },
      gateResults: { listByRun: () => {
        readTable("gate_results");
        return [...gates];
      } },
      runCheckpoints: { listByItem: () => {
        readTable("run_checkpoints");
        return [...checkpoints];
      } },
      timelineEvents: { page: () => observedEmpty("run_evidence") },
    },
  } as unknown as AuthorityDatabase;
  return { database, readTable, gates, checkpoints, entries };
}
