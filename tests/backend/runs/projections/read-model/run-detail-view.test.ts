import { expect, it } from "vitest";
import { separationsIdentityCheckModule } from "../../../../support/helpers/registered-workflows.js";
import { createSeparationIdentityPacketFixture } from "../../../../support/helpers/separation-identity-packet-fixture.js";
import { timelineCheckpointReference } from "../../../../../src/models/events/timeline.js";
import { RunCheckpointRecordSchema } from "../../../../../src/models/workflow/checkpoint.js";
import { MatchIdentityOutputSchema, SeparationsMatchIdentity } from "../../../../../src/models/workflows/separations/match-identity.js";
import { taskImplFingerprint } from "../../../../../src/workflow-kit/fingerprints.js";
import { deriveIdentityEvidenceDigest, IdentityApprovalResultSchema } from "../../../../../src/rules/separations/index.js";
import { deriveSchemaHash } from "../../../../../src/models/validation/schema-bound-value.js";
import { detailDescriptors } from "../../../../../src/backend/app/composition/dashboard/run-detail.js";
import { runDetailView } from "../../../../../src/backend/runs/projections/read-model/run-detail-view.js";
import { laneReply, PANEL_SECTIONS, type RunDetailLaneResources } from "../../../../../src/backend/runs/queries/run-detail/read-lane.js";
import { buildRunSection } from "../../../../../src/backend/runs/queries/run-sections.js";
import type { RunDetailQueryDeps } from "../../../../../src/backend/runs/queries/run-detail-types.js";
import { runViewSource } from "../../../../support/helpers/backend/run-view-source.js";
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
  let through = 0;
  const { database, readTable, gates, checkpoints, entries } = runViewSource(rows);
  let historyReads = 0;
  const native = archive ? Object.assign({}, database, { authority: { ...database.authority,
    runs: { ...database.authority.runs, get: (id: string) => id === root.envelope.runId ? undefined : database.authority.runs.get(id) } } }) : database;
  const history = archive ? Object.assign({}, database, { authority: { ...database.authority,
    runs: { ...database.authority.runs, get: (id: string) => {
      historyReads++;
      return database.authority.runs.get(id);
    } } } }) : database;
  const host = createReadModel(message => replica.request(message));
  const replica = createModelReplica({ database: native, history, emit: host.publish, runView: {
    highWaterMark: () => through,
    render: ({ entity, entities }) => {
      readTable("run_evidence");
      return {
        gates: entity?.gates, checkpoints: entity?.checkpoints, through,
        versions: rows.map(row => entities.runs.get(row.envelope.runId)?.run.version),
      };
    },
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

it("observes identity-gate checkpoint reads and replaces both sessions' dependencies on each render", async () => {
  const { descriptor } = separationsIdentityCheckModule;
  const run = runRecordOf({ seed: 55, workflow: descriptor.id, descriptor, version: 4, claimGeneration: 1,
    lifecycle: { state: "parked-gate", gateId: "identity-approval", parkedAt: "2026-12-07T10:13:37.000Z", resumeAt: "approval" } });
  const native = runViewSource([run]), history = runViewSource([run]);
  const { runId } = run.envelope;
  const { packetWithPlan, GATE_NOW } = createSeparationIdentityPacketFixture();
  const packet = packetWithPlan();
  const checkpoint = RunCheckpointRecordSchema.parse({
    runId, workflowId: descriptor.id, itemId: run.envelope.itemId, nodeId: "comparison",
    attempt: run.envelope.attempt, claimGeneration: run.claimGeneration, writtenAt: GATE_NOW,
    descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint,
    implFingerprint: taskImplFingerprint(SeparationsMatchIdentity), provenance: [],
    output: { schemaHash: deriveSchemaHash(MatchIdentityOutputSchema, "output"),
      value: { packet, approvalRequired: true, evidenceDigest: deriveIdentityEvidenceDigest(packet) } },
  });
  let renders = 0, checkpoints = 0;
  let saved = false;
  function lookup() {
    history.readTable("run_checkpoints");
    checkpoints++;
    return saved ? checkpoint : undefined;
  }
  const deps = {
    runReader: { read: () => {
      native.readTable("runs");
      return { state: "present", run };
    } },
    descriptors: { resolve: () => ({ gateNodes: [{ nodeId: "identity-approval", label: "Identity Approval", dependsOn: ["comparison"],
      resultSchemaHash: deriveSchemaHash(IdentityApprovalResultSchema, "output") }] }) },
    canonical: { descriptors: { resolve: () => descriptor }, database: { authority: {
      runCheckpoints: { latest: lookup, listByAttempt: () => {
        const row = lookup();
        return row ? [row] : [];
      } },
      timelineEvents: { get() {
        history.readTable("run_evidence");
        return { payload: { kind: "checkpoint-recorded", checkpoint: timelineCheckpointReference(checkpoint),
          workflow: descriptor.id, runId, attempt: checkpoint.attempt, claimGeneration: checkpoint.claimGeneration } };
      } },
    } } },
    timeline: { withReadSnapshot: <T>(read: () => T) => read(), highWaterMark: () => 7,
      page() {
        native.readTable("run_evidence");
        return [];
      } },
    projection: { queueSurface: () => undefined },
  } as unknown as RunDetailQueryDeps;
  const host = createReadModel(request => replica.request(request));
  const replica = createModelReplica({ database: native.database, history: history.database, emit: host.publish,
    runView: { highWaterMark: () => 7, render() {
      renders++;
      if (renders === 1) native.readTable("commands");
      return buildRunSection(deps, runId, "identity-gate");
    } } });
  const key = `run-panel:${runId}` as const;
  const pending = host.readModel.open(key, new AbortController().signal);
  replica.step();
  replica.step();
  expect(JSON.parse(await pending)).toMatchObject({ section: "identity-gate", payload: { state: "missing" } });
  expect(checkpoints).toBeGreaterThan(0);
  for (const [index, table] of (["commands", "commands", "run_checkpoints"] as const).entries()) {
    saved = table === "run_checkpoints";
    native.entries.push({ table, seq: index + 1, keys: [], op: "update", rowKey: ["fixture"] });
    replica.step();
    expect(renders).toBe(index === 2 ? 3 : 2);
  }
  expect(host.readModel.body(key)?.seq).toBe(3);
  expect(JSON.parse(host.readModel.body(key)?.body ?? "null")).toMatchObject({
    section: "identity-gate", payload: { state: "available", value: { runId, approvalShape: "one-click" } },
  });
  expect(() => native.database.changes.observeReads(() => {}, () => buildRunSection(deps, runId, "identity-gate")))
    .toThrow("fixture-authority-read-outside-render");
  expect(lookup).toThrow("fixture-authority-read-outside-render");
});

it.each(PANEL_SECTIONS.filter(section => section !== "captures"))("observes absent authority reads in the %s renderer", async section => {
  const { database, entries, readTable } = runViewSource([]);
  const { runId } = runRecordOf({ seed: 56 }).envelope;
  const deps = {
    runReader: { read() {
      readTable("deleted_runs");
      return { state: "absent" };
    } },
    canonical: { database },
  } as unknown as RunDetailQueryDeps;
  const host = createReadModel(request => replica.request(request));
  const replica = createModelReplica({ database, history: database, emit: host.publish, runView: {
    highWaterMark: () => 0,
    render: () => laneReply(() => buildRunSection(deps, runId, section)),
  } });
  const key = `run-panel:${runId}` as const;
  const pending = host.readModel.open(key, new AbortController().signal);
  replica.step();
  replica.step();
  expect(JSON.parse(await pending)).toMatchObject({ state: "refused", name: "TargetNotFoundError" });
  entries.push({ table: "deleted_runs", seq: 1, keys: ["run:peer"], rowKey: ["peer"], op: "insert" });
  replica.step();
  expect(host.readModel.body(key)?.seq).toBe(1);
  expect(() => buildRunSection(deps, runId, section)).toThrow("fixture-authority-read-outside-render");
});

it("warms only finished standalone runs with a short log and never a reviewed workflow", () => {
  const endedAt = "2026-12-07T10:13:37.000Z";
  const lifecycle = { state: "terminal", outcome: "cancelled", endedAt } as const;
  const pages: unknown[] = [];
  let events = 0;
  const timeline = { page(request: { limit: number }) {
    pages.push(request);
    return Array.from({ length: Math.min(events, request.limit) });
  } };
  const { warm } = runDetailView({ deps: { timeline, canonical: { descriptors: detailDescriptors } } } as unknown as RunDetailLaneResources, () => { throw new Error("fixture-projection-unexpected"); });
  if (warm === undefined) throw new Error("run view warmup missing");
  const suits = (run: ReturnType<typeof runRecordOf>, edges: unknown[] = []) =>
    warm.suits({ run, parent: run.envelope.parent, edges } as unknown as Parameters<typeof warm.suits>[0]);
  expect(suits(runRecordOf({ seed: 61, lifecycle }))).toBe(true);
  expect(suits(runRecordOf({ seed: 61 }))).toBe(false);
  expect(suits(runRecordOf({ seed: 61, lifecycle, workflow: "ocr" }))).toBe(false);
  expect(suits(runRecordOf({ seed: 61, lifecycle, workflow: "missing-workflow" }))).toBe(false);
  expect(suits(runRecordOf({ seed: 62, lifecycle, parentSeed: 61 }))).toBe(false);
  expect(suits(runRecordOf({ seed: 61, lifecycle }), [{}])).toBe(false);
  expect(pages).toEqual([]);
  const { runId } = runRecordOf({ seed: 61 }).envelope;
  for (const [count, log] of [[0, "empty"], [1, "short"], [50, "short"], [51, "long"], [5_000, "long"]] as const) {
    events = count;
    expect(warm.log(runId)).toBe(log);
  }
  expect(pages).toEqual(Array.from({ length: 5 }, () => ({ after: 0, runId, limit: 51 })));
});
