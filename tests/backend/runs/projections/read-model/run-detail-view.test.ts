import { expect, it } from "vitest";
import type { AuthorityDatabase } from "../../../../../src/backend/storage/sqlite/authority-database.js";
import type { ChangeEntry } from "../../../../../src/backend/storage/sqlite/authority-change-log.js";
import { createModelReplica } from "../../../../../src/backend/storage/sqlite/read-model/model-replica.js";
import { createReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";

function world(archive = false) {
  const at = "2026-12-07T10:13:37.000Z";
  const active = { claimGeneration: 1, lifecycle: { state: "running", workerId: "person-lookup-worker-1", claimedAt: at, heartbeatAt: at } };
  const root = archive ? runRecordOf({ seed: 41, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: at } })
    : runRecordOf({ seed: 41, ...active });
  const child = runRecordOf({ seed: 42, parentSeed: 41, workflow: "ocr" });
  const page = runRecordOf({ seed: 43, parentSeed: 42, workflow: "ocr-page" });
  const rows = [root, child, page];
  const entries: ChangeEntry[] = [];
  const gates: string[] = [], checkpoints: string[] = [];
  let through = 0;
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
  let historyReads = 0;
  const native = archive ? Object.assign({}, database, { authority: { ...database.authority,
    runs: { ...database.authority.runs, get: (id: string) => id === root.envelope.runId ? undefined : database.authority.runs.get(id) } } }) : database;
  const history = archive ? Object.assign({}, database, { authority: { ...database.authority,
    runs: { ...database.authority.runs, get: (id: string) => { historyReads++; return database.authority.runs.get(id); } } } }) : database;
  const host = createReadModel(message => replica.request(message));
  const replica = createModelReplica({ database: native, history, emit: host.publish, runView: {
    highWaterMark: () => through,
    render: ({ entity, entities }) => ({
      gates: entity?.gates, checkpoints: entity?.checkpoints, through,
      versions: rows.map(row => entities.runs.get(row.envelope.runId)?.run.version),
    }),
  } });
  const settle = () => {
    for (let i = 0; i < 10; i++) if (!replica.step()) return;
    throw new Error("run model did not settle");
  };
  function commit(table: ChangeEntry["table"], keys: ChangeEntry["keys"]) {
    entries.push({ table, keys, seq: entries.length + 1, rowKey: ["fixture"], op: "update" });
    settle();
  }
  return { active, historyReads: () => historyReads, model: host.readModel, settle, commit, root, rows, gates, checkpoints, advance: () => { through++; } };
}

it.each(["run-detail", "run-panel"] as const)("refreshes the open %s for each dependency at the committed sequence", async surface => {
  const f = world();
  const { runId, workflow, itemId } = f.root.envelope;
  const key = `${surface}:${runId}` as const;
  const opened = f.model.open(key, new AbortController().signal);
  f.settle();
  await opened;
  const check = (seq: number, expected: object) => {
    const body = f.model.body(key);
    expect(body?.seq).toBe(seq);
    expect(JSON.parse(body?.body ?? "null")).toMatchObject(expected);
  };
  check(0, { versions: [1, 1, 1], gates: [], checkpoints: [], through: 0 });
  for (const [index, row] of f.rows.entries()) {
    f.rows[index] = runRecordOf({ seed: 41 + index, version: 2, workflow: row.envelope.workflow,
      ...(index === 0 ? f.active : { parentSeed: 40 + index }) });
    f.commit("runs", [`run:${row.envelope.runId}`]);
    check(index + 1, { versions: [2, index >= 1 ? 2 : 1, index >= 2 ? 2 : 1] });
  }
  f.gates.push("resolved");
  f.commit("gate_results", [`run:${runId}`]);
  check(4, { gates: ["resolved"] });
  f.checkpoints.push("saved");
  f.commit("run_checkpoints", [`item:${JSON.stringify([workflow, itemId])}`]);
  check(5, { checkpoints: ["saved"] });
  f.commit("run_evidence", [`run:${runId}`]);
  check(6, { through: 0 });
  f.advance();
  f.settle();
  check(6, { through: 1 });
});

it("rejects a run open at the caller deadline while rebuilding", async () => {
  const { model, root, settle } = world();
  const controller = new AbortController();
  const key = `run-detail:${root.envelope.runId}` as const;
  const pending = model.open(key, controller.signal);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
  expect(model.body(key)).toBeUndefined();
  const retry = model.open(key, new AbortController().signal);
  settle();
  expect(JSON.parse(await retry)).toMatchObject({ versions: [1, 1, 1], through: 0 });
});


it("loads history on first open, reuses it warm and refreshes its item and child dependencies", async () => {
  const f = world(true);
  const { runId, workflow, itemId } = f.root.envelope;
  const key = `run-detail:${runId}` as const;
  f.settle();
  expect(f.historyReads()).toBe(0);
  const open = () => {
    const pending = f.model.open(key, new AbortController().signal);
    f.settle();
    return pending;
  };
  const first = await open();
  expect(await open()).toBe(first);
  expect(f.historyReads()).toBe(1);
  f.checkpoints.push("latest");
  f.commit("run_checkpoints", [`item:${JSON.stringify([workflow, itemId])}`]);
  expect(f.model.body(key)?.seq).toBe(1);
  expect(JSON.parse(f.model.body(key)?.body ?? "null")).toMatchObject({ checkpoints: ["latest"] });
  const child = runRecordOf({ seed: 42, parentSeed: 41, workflow: "ocr", version: 3 });
  f.rows[1] = child;
  f.commit("runs", [`run:${child.envelope.runId}`]);
  expect(f.model.body(key)?.seq).toBe(2);
  expect(JSON.parse(f.model.body(key)?.body ?? "null")).toMatchObject({ versions: [null, 3, 1] });
});
