import { expect, it } from "vitest";
import type { AuthorityDatabase } from "../../../../../src/backend/storage/sqlite/authority-database.js";
import type { ChangeEntry } from "../../../../../src/backend/storage/sqlite/authority-change-log.js";
import type { ModelFrame } from "../../../../../src/backend/storage/sqlite/read-model/model-protocol.js";
import { createModelReplica } from "../../../../../src/backend/storage/sqlite/read-model/model-replica.js";
import { createReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { IsoInstantSchema } from "../../../../../src/rules/identity/ids.js";
import { NOW, UUID_1 } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { AT, runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { runViewSource } from "../../../../support/helpers/backend/run-view-source.js";
import { runEvidence } from "../../../../../src/backend/storage/sqlite/read-model/model-entities.js";
import { authorityIntegrityError } from "../../../../../src/backend/storage/sqlite/authority-errors.js";

function publishingWorld() {
  const runs = [41, 42, 43, 44, 45, 46].map(seed => runRecordOf({ seed }));
  const { database, entries, readTable } = runViewSource(runs);
  const rendered: string[] = [], frames: ModelFrame[] = [];
  const live = { publishing: true, moves: 0 };
  const commit = (table: ChangeEntry["table"] = "notifications", keys: ChangeEntry["keys"] = []) => {
    entries.push({ seq: entries.length + 1, table, op: "update", keys, rowKey: ["fixture"] });
  };
  const withAuthorityReadSnapshot = <T>(read: () => T): T => {
    if (live.moves > 0) {
      live.moves--;
      commit();
    }
    return read();
  };
  const history: AuthorityDatabase = Object.assign({}, database, { withAuthorityReadSnapshot });
  const host = createReadModel(message => replica.request(message));
  const replica = createModelReplica({ database, history, emit: frame => {
      frames.push(frame);
      host.publish(frame);
    },
    notifications: { update: () => true, render(_entities, _native, _history, { key }) {
      readTable("notifications");
      readTable("runs");
      rendered.push(key);
      if (live.publishing) commit();
      return [];
    } },
    runView: { highWaterMark: () => 0, render({ id }) {
      readTable("runs");
      rendered.push(id);
      return { id };
    } } });
  const keys = runs.map(({ envelope }) => `run-panel:${envelope.runId}` as const);
  const step = () => {
    rendered.length = 0;
    replica.step();
    const frame = frames.at(-1);
    return frame?.state === "live" ? frame.views.map(({ key }) => key) : [];
  };
  step();
  step();
  return { live, commit, rendered, step, keys, ids: runs.map(({ envelope }) => envelope.runId), model: host.readModel };
}

it("holds one corrupt terminal result without re-reading it or refusing other run entities", () => {
  const runs = [51, 52].map(seed => runRecordOf({ seed, lifecycle: { state: "terminal", outcome: "done", endedAt: AT.toISOString() } }));
  const { database, readTable } = runViewSource(runs);
  const [corrupt, other] = runs;
  expect(corrupt && other).toBeDefined();
  if (corrupt === undefined || other === undefined) throw new Error("missing run fixture");
  const failure = authorityIntegrityError("terminal-result-completion-mismatch");
  const reads: string[] = [];
  Object.assign(database.authority.runResults, { get(id: string) {
    reads.push(id);
    readTable("run_results");
    if (id === corrupt.envelope.runId) throw failure;
    return undefined;
  } });
  const first = runEvidence(database.authority, corrupt, database);
  const second = runEvidence(database.authority, other, database);
  expect(() => first.result).toThrow(failure.message);
  expect(() => first.result).toThrow(failure.message);
  expect(second.result).toBeUndefined();
  expect(reads).toEqual([corrupt.envelope.runId, other.envelope.runId]);
});

it("publishes a newly opened run in one attempt while notifications keep publishing", async () => {
  const { live, commit, rendered, step, keys: [key = "run-panel:missing"], ids: [id], model } = publishingWorld();
  const signal = AbortSignal.timeout(5_000);
  const opened = model.open(key, signal);
  expect(step()).toEqual([key]);
  expect(rendered).toEqual([id]);
  expect(JSON.parse(await opened)).toEqual({ id });
  expect(step()).toContain("notifications");
  live.publishing = false;
  step();
  commit("runs", [`run:${id ?? ""}`]);
  const again = model.open(key, signal);
  expect(step()).toEqual(expect.arrayContaining([key, "notifications"]));
  expect(JSON.parse(await again)).toEqual({ id });
});

it("publishes the waiting views every second step while a run opens on every step", async () => {
  const { step, keys, ids, model } = publishingWorld();
  const signal = AbortSignal.timeout(5_000);
  const published: boolean[] = [];
  for (const [index, key] of keys.entries()) {
    const opened = model.open(key, signal);
    const views = step();
    expect(views).toContain(key);
    expect(JSON.parse(await opened)).toEqual({ id: ids[index] });
    published.push(views.includes("notifications"));
  }
  expect(published).toEqual([false, true, false, true, false, true]);
});

it("keeps an opened run first after the authority moves under its render", async () => {
  const { live, rendered, step, keys: [key = "run-panel:missing"], ids: [id], model } = publishingWorld();
  const opened = model.open(key, AbortSignal.timeout(5_000));
  live.moves = 1;
  expect(step()).toEqual([]);
  expect(rendered).toEqual([]);
  expect(model.body(key)).toBeUndefined();
  expect(step()).toEqual([key]);
  expect(rendered).toEqual([id]);
  expect(JSON.parse(await opened)).toEqual({ id });
  expect(step()).toContain("notifications");
});

it.each(["synchronous render lifecycle", "serialize lifecycle"])("starts no notification snapshot after close during %s", phase => {
  const { database } = runViewSource([]);
  const frames: ModelFrame[] = [];
  let closing = false, snapshots = 0, renders = 0;
  const history = Object.assign({}, database, {
    withAuthorityReadSnapshot<T>(read: () => T) {
      if (closing) snapshots++;
      return read();
    },
  });
  const replica = createModelReplica({
    database, history, emit: frame => frames.push(frame),
    closing: () => closing,
    activity: name => { if (name.startsWith(phase)) closing = true; },
    notifications: { update: () => true, render(_entities, _native, _history, read) {
      renders++;
      read.checkClosing();
      return [];
    } },
  });
  expect(replica.step()).toBe(true);
  expect(replica.step()).toBe(false);
  expect(closing).toBe(true);
  expect(snapshots).toBe(0);
  expect(renders).toBe(0);
  expect(frames).toEqual([]);
});

it.each([false, true])("publishes the final lifecycle read with close during serialization set to %s", async close => {
  const { database } = runViewSource([]);
  const host = createReadModel(message => replica.request(message));
  let closing = false;
  const replica = createModelReplica({
    database, history: database, emit: host.publish,
    closing: () => closing,
    activity: name => { if (name === "serialize lifecycle") closing = close; },
  });
  const opened = host.readModel.open("lifecycle", AbortSignal.timeout(5_000));
  expect(replica.step()).toBe(true);
  expect(replica.step()).toBe(false);
  expect(closing).toBe(close);
  const body = await opened;
  expect(body).toContain('"quitReady":true');
  expect(host.readModel.body("lifecycle")).toMatchObject({ body, seq: 0 });
});

it.each(["dependency", "stringify", "native snapshot"])("stops superseded lifecycle work at the %s barrier", barrier => {
  let closing = false, phase = "", groups = 0, serialized = 0;
  const trace: string[] = [], frames: ModelFrame[] = [];
  const at = IsoInstantSchema.parse(NOW);
  const pause = { origin: "operator", state: "paused", commandId: UUID_1, requestedAt: at, pausedAt: at } as const;
  const rows = [41, 42].map(seed => ({ ...runRecordOf({ seed }), pause: { ...pause, toJSON() {
    serialized++;
    if (barrier === "stringify") closing = true;
    return pause;
  } } }));
  const { database } = runViewSource(rows);
  Object.assign(database.authority.dependencies, { groups() {
    groups++;
    if (barrier === "dependency") closing = true;
    return [];
  } });
  const native = Object.assign({}, database, { withAuthorityReadSnapshot<T>(read: () => T) {
    if (serialized > 0) {
      trace.push("enter " + phase);
      if (barrier === "native snapshot") closing = true;
    }
    const value = read();
    if (serialized > 0) trace.push("leave " + phase);
    return value;
  } });
  const history = Object.assign({}, database, { withAuthorityReadSnapshot<T>(read: () => T) {
    if (serialized > 0) trace.push("history " + phase);
    return read();
  } });
  const replica = createModelReplica({ database: native, history, closing: () => closing, emit: frame => frames.push(frame),
    activity: name => { phase = name; }, notifications: { update: () => true, render: () => [] } });
  expect(replica.step()).toBe(true);
  expect(replica.step()).toBe(false);
  expect(closing).toBe(true);
  expect(groups).toBe(barrier === "dependency" ? 1 : 2);
  expect(serialized).toBe(barrier === "dependency" ? 0 : 2);
  expect(trace).toEqual(barrier === "dependency" ? [] : barrier === "stringify" ? ["leave finish lifecycle snapshot"]
    : ["leave finish lifecycle snapshot", "enter notifications native snapshot"]);
  expect(frames).toEqual([]);
});

function recordedViews() {
  const row = runRecordOf({ seed: 85 });
  const rows = [row];
  const { database, readTable, entries } = runViewSource(rows);
  const host = createReadModel(message => replica.request(message));
  const keys = ["queue-day:2026-09-09", "notification-list", `run-panel:${row.envelope.runId}`, "lifecycle", "notifications"] as const;
  const replica = createModelReplica({ database, history: database, emit: host.publish,
    queueView({ entities }) {
      return { value: { slots: entities.globals.slots, batches: entities.globals.batches,
        admission: entities.globals.application.admission, audit: readTable("command_audits"),
        provenance: readTable("run_references"), leases: readTable("auth_leases") } };
    },
    notifications: { update: () => false, render(entities, _native, _history, { key }) {
      if (key === "notifications") return entities.globals.notices;
      return { linked: entities.runs.get(row.envelope.runId)?.run.version,
        workers: readTable("worker_slots"), audit: readTable("command_audits") };
    } },
    runView: { highWaterMark: () => 0, render() {
      return { workbook: readTable("workbook_operations"), library: readTable("workbook_library"),
        slots: readTable("worker_slots"), admission: readTable("commands"), audit: readTable("command_audits"),
        attempts: readTable("runs"), fingerprint: readTable("run_failures"), evidence: readTable("run_evidence"),
        writes: readTable("write_attempts"), intent: readTable("write_intents"), revision: readTable("ocr_review_revisions"),
        approval: readTable("ocr_approved_snapshots"), checkpoint: readTable("run_checkpoints") };
    } },
  });
  const settle = () => {
    for (let i = 0; i < 10; i++) if (!replica.step()) return;
    throw new Error("recorded views did not settle");
  };
  const commit = (table: ChangeEntry["table"], peer = false) => {
    const changed = runRecordOf({ seed: peer ? 86 : 85, version: 2 });
    if (table === "runs") rows[peer ? 1 : 0] = changed;
    entries.push({ table, op: "update", rowKey: ["fixture"], seq: 1,
      keys: table === "runs" || table === "run_failures" || table === "gate_results" ? [`run:${changed.envelope.runId}`] : [] });
    settle();
  };
  const model = host.readModel;
  const opens = keys.map(key => model.open(key, new AbortController().signal));
  settle();
  return { keys, model, commit, ready: Promise.all(opens) };
}

it.each([
  ["Queue audit", 0, "command_audits"],
  ["Queue worker slots", 0, "worker_slots"],
  ["Queue admission", 0, "commands"],
  ["Queue batch grouping", 0, "run_batches"],
  ["Assistant start provenance", 0, "run_references"],
  ["Queue Duo lease", 0, "auth_leases"],
  ["notification linked run", 1, "runs"],
  ["notification worker eligibility", 1, "worker_slots"],
  ["notification journal", 1, "command_audits"],
  ["panel workbook edit", 2, "workbook_operations"],
  ["panel parked write audit", 2, "command_audits"],
  ["panel retired worker", 2, "worker_slots"],
  ["panel admission", 2, "commands"],
  ["panel competing attempt", 2, "runs"],
  ["panel worker claim or release", 2, "runs"],
  ["panel peer failure fingerprint", 2, "run_failures"],
  ["panel workbook library edit", 2, "workbook_library"],
  ["panel run evidence", 2, "run_evidence"],
  ["panel write attempt", 2, "write_attempts"],
  ["panel parked write intent", 2, "write_intents"],
  ["panel OCR revision", 2, "ocr_review_revisions"],
  ["panel OCR approval", 2, "ocr_approved_snapshots"],
  ["panel identity checkpoint", 2, "run_checkpoints"],
] as const)("republishes %s on its input alone", async (_name, index, table) => {
  const { keys, model, commit, ready } = recordedViews();
  await ready;
  const key = keys[index];
  const before = model.body(key);
  expect(before?.seq).toBe(0);
  commit(table, index === 2);
  expect(model.body(key)?.seq).toBe(1);
  expect(model.body(key)?.body).not.toEqual(before?.body);
});

it.each(["assistant_conversations", "gate_results"] as const)("preserves every cached body on an unread %s commit", async table => {
  const { keys, model, commit, ready } = recordedViews();
  await ready;
  const before = keys.map(key => model.body(key));
  expect(before.every(body => body !== undefined)).toBe(true);
  commit(table);
  expect(model.position().seq).toBe(1);
  expect(keys.map(key => model.body(key))).toEqual(before);
});

it("reads a settlement only while the observed run is terminal", async () => {
  const seed = 87;
  const run = runRecordOf({ seed });
  const rows = [run];
  const { database, entries, readTable } = runViewSource(rows);
  const key = `run-detail:${run.envelope.runId}` as const;
  let lookups = 0;
  Object.assign(database.authority.runResults, { get() {
    lookups++;
    readTable("run_results");
    return { settlement: true };
  } });
  const host = createReadModel(message => replica.request(message));
  const replica = createModelReplica({ database, history: database, emit: host.publish,
    runView: { highWaterMark: () => 0, render: ({ entity }) => entity?.result ?? null } });
  const opened = host.readModel.open(key, new AbortController().signal);
  replica.step();
  replica.step();
  expect(await opened).toBe("null");
  expect(lookups).toBe(0);
  const publish = (row: typeof run) => {
    rows[0] = row;
    entries.push({ table: "runs", op: "update", keys: [`run:${run.envelope.runId}`],
      rowKey: [run.envelope.runId], seq: entries.length + 1 });
    replica.step();
    return host.readModel.body(key);
  };
  const terminal = runRecordOf({ seed, version: 2, lifecycle: {
    state: "terminal", outcome: "cancelled", endedAt: "2026-12-19T12:00:00.000Z",
  } });
  expect(publish(terminal)).toMatchObject({ seq: 1, body: JSON.stringify({ settlement: true }) });
  expect(publish(runRecordOf({ seed, version: 3 }))).toMatchObject({ seq: 2, body: "null" });
  expect(lookups).toBe(1);
});

it("reports notification activity counts without subscribing the view to those counts", () => {
  const row = runRecordOf({ seed: 85 });
  const { database, entries } = runViewSource([row]);
  const activity: string[] = [], frames: ModelFrame[] = [];
  const replica = createModelReplica({
    database, history: database, emit: frame => { frames.push(frame); },
    activity: phase => { activity.push(phase); },
    notifications: { update: () => false, render: () => [] },
  });
  replica.step();
  replica.step();
  expect(activity).toContainEqual(expect.stringMatching(/^notifications snapshot .*\(0 notices, 1 runs\)$/u));
  const initial = frames.at(-1);
  expect(initial?.state === "live" && initial.views.some(view => view.key === "notifications")).toBe(true);
  entries.push({ table: "notifications", op: "update", rowKey: ["fixture"], keys: [], seq: 1 },
    { table: "runs", op: "update", rowKey: ["fixture"], keys: [`run:${row.envelope.runId}`], seq: 2 });
  replica.step();
  const next = frames.at(-1);
  expect(next).toMatchObject({ state: "live", seq: 2 });
  expect(next?.state === "live" && next.views.some(view => view.key === "notifications")).toBe(false);
});
