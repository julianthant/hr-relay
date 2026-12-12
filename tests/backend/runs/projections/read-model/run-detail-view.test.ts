import { expect, it } from "vitest";
import type { AuthorityDatabase } from "../../../../../src/backend/storage/sqlite/authority-database.js";
import type { ChangeEntry } from "../../../../../src/backend/storage/sqlite/authority-change-log.js";
import { createModelReplica } from "../../../../../src/backend/storage/sqlite/read-model/model-replica.js";
import { createReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";

function world() {
  const root = runRecordOf({ seed: 41 });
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
  const host = createReadModel(message => replica.request(message));
  const replica = createModelReplica({ database, history: database, emit: host.publish, runView: {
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
  return { model: host.readModel, settle, commit, root, rows, gates, checkpoints, advance: () => { through++; } };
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
      ...(index === 0 ? {} : { parentSeed: 40 + index }) });
    f.commit("runs", [`run:${row.envelope.runId}`]);
    check(index + 1, { versions: [2, index >= 1 ? 2 : 1, index >= 2 ? 2 : 1] });
  }
  f.gates.push("resolved");
  f.commit("gate_results", [`run:${runId}`]);
  check(4, { gates: ["resolved"] });
  f.checkpoints.push("saved");
  f.commit("run_checkpoints", [`item:${JSON.stringify([workflow, itemId])}`]);
  check(5, { checkpoints: ["saved"] });
  f.advance();
  f.settle();
  check(5, { through: 1 });
});

it("rejects a run open at the caller deadline while rebuilding", async () => {
  const { model, root } = world();
  const controller = new AbortController();
  const key = `run-detail:${root.envelope.runId}` as const;
  const pending = model.open(key, controller.signal);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
  expect(model.body(key)).toBeUndefined();
});
