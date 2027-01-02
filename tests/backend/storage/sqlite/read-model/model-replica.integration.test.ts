import { runViewSource } from "../../../../support/helpers/backend/run-view-source.js";
import { AuthoritySnapshotChangedError } from "../../../../../src/backend/storage/sqlite/authority-errors.js";
import { createCommandKernelTestWorld } from "../../../../support/helpers/backend/command-kernel-harness.js";
import { singleAppliedRunId } from "../../../../support/fixtures/operator-command-fixtures.js";
import { AuthorityDatabase } from "../../../../support/helpers/synthetic-database-admission.js";
import { afterEach, expect, it, vi } from "vitest";
import { systemClock } from "../../../../../src/rules/time/clock.js";
import type { ModelFrame, ModelRequest } from "../../../../../src/backend/storage/sqlite/read-model/model-protocol.js";
import { createModelReplica } from "../../../../../src/backend/storage/sqlite/read-model/model-replica.js";
import type { QueueView } from "../../../../../src/backend/storage/sqlite/read-model/model-views.js";
import { createReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { CONFIG_SNAPSHOT } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { openBoundDatabaseFixture } from "../../../../support/helpers/admission-fixture.js";
import { runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { claimRun, databaseOf, lane } from "../../../../support/helpers/backend/model-replica.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

async function databaseFor(name: string) {
  const f = await openBoundDatabaseFixture(name);
  cleanups.push(() => f.close());
  f.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  return f.database;
}

const unavailable = { code: "DASHBOARD_READ_MODEL_UNAVAILABLE" };

it("refreshes only a pinned panel below the recovery floor without another commit", async () => {
  const database = await databaseFor("model-panel-floor");
  const run = runRecordOf({ seed: 81 });
  database.authority.runs.enqueue(run);
  const key = `run-panel:${run.envelope.runId}` as const;
  const { host: { readModel }, frames, settle } = lane(database);
  const owner = new AbortController(), recovery = new AbortController();
  let request = 0;
  const original = readModel.open(key, owner.signal, undefined, { onIssued: id => { request = id; } });
  settle();
  const body = await original;
  const before = readModel.position().seq;
  expect(readModel.body(key)).toMatchObject({ seq: before, body });

  database.authority.runs.enqueue(runRecordOf({ seed: 82 }));
  settle();
  const position = readModel.position().seq;
  expect(position).toBeGreaterThan(before);
  expect(readModel.body(key)).toMatchObject({ seq: before, body });
  const minimum = () => ({ request, position });
  expect(readModel.body(key, minimum())).toBeUndefined();
  const pending = readModel.open(key, recovery.signal, undefined, { minimum });
  try {
    settle();
    expect(frames.at(-1)).toMatchObject({ state: "live", seq: position, views: [{ key, pinned: true, bodySeq: position }] });
    expect(readModel.body(key, minimum())).toMatchObject({ seq: position, body });
    await expect(pending).resolves.toBe(body);
  } finally {
    recovery.abort();
    await Promise.allSettled([pending]);
    settle();
    owner.abort();
  }
  expect(frames.at(-1)).toMatchObject({ views: [{ key, pinned: true, bodySeq: position }] });
  settle();
  expect(frames.at(-1)).toMatchObject({ views: [{ key, pinned: false, bodySeq: position }] });
});

it("walks native runs once across startup pages and stops on a full final page", async () => {
  const database = await databaseFor("model-startup-pages");
  database.withAuthorityTransaction(({ runs }) => {
    for (let seed = 1; seed <= 50; seed++) runs.enqueue(runRecordOf({ seed }));
  });
  const expected = database.authority.runs.listPage({ offset: 0, limit: 50 });
  expect(expected).toHaveLength(50);
  const scans = vi.fn();
  const { host: { readModel }, settle } = lane(database, { queueView: ({ entities }) => {
    const values = entities.runs.values.bind(entities.runs);
    vi.spyOn(entities.runs, "values").mockImplementation(() => {
      scans();
      return values();
    });
    return { value: [] };
  } });
  const owner = new AbortController();
  settle();
  const queue = readModel.open("queue-day:2026-09-09", owner.signal);
  settle();
  await queue;
  const first = readModel.open("startup:0", owner.signal);
  settle();
  expect(JSON.parse(await first)).toEqual({ runs: expected.slice(0, 25), next: 25 });
  const second = readModel.open("startup:25", owner.signal);
  settle();
  expect(JSON.parse(await second)).toEqual({ runs: expected.slice(25), next: null });
  expect(scans).toHaveBeenCalledTimes(1);
  owner.abort();
});

it("keeps the second partial open pinned across a delayed refusal, stale release and worker reattach", async () => {
  const database = await databaseFor("model-delayed-refusal");
  const key = "queue-day:2026-09-09";
  const frames: ModelFrame[] = [];
  let broken = true;
  const worker = () => createModelReplica({ database, history: database, emit: frame => { frames.push(frame); },
    queueView: () => {
      if (broken) throw new Error("day unavailable");
      return { value: "recovered", partial: true };
    } });
  let replica = worker();
  const host = createReadModel(message => { replica.request(message); });
  const deliver = () => {
    const frame = frames.shift();
    if (frame?.state !== "live") throw new Error("expected live frame");
    host.publish(frame);
    return frame;
  };
  const a = new AbortController(), b = new AbortController();
  const first = expect(host.readModel.open(key, a.signal)).rejects.toMatchObject(unavailable);
  expect(replica.step()).toBe(true);
  expect(replica.step()).toBe(false);
  broken = false;
  const second = host.readModel.open(key, b.signal);
  a.abort();
  await first;
  const detail: unknown = expect.stringMatching(/^Error/u);
  expect(deliver().failed).toContainEqual({ key, state: "refused", ...unavailable, cause: { detail } });
  expect(replica.step()).toBe(false);
  expect(deliver().views).toContainEqual(expect.objectContaining({ key, pinned: true, partial: true }));
  await expect(second).resolves.toBe('"recovered"');
  host.publish({ state: "rebuilding" });
  replica = worker();
  host.reopen();
  expect(replica.step()).toBe(true);
  expect(replica.step()).toBe(false);
  expect(deliver().views).toContainEqual(expect.objectContaining({ key, pinned: true }));
  b.abort();
  expect(replica.step()).toBe(false);
  expect(deliver().removed).toContain(key);
  expect(host.readModel.body(key)).toBeUndefined();
});

it("refuses only the first replay of two pending Queue opens and releases the second on abort", async () => {
  const database = await databaseFor("model-replay-refusal");
  const key = "queue-day:2026-09-09";
  const requests: ModelRequest[] = [];
  const host = createReadModel(message => { if (message.kind !== "model-touch") requests.push(message); });
  const a = new AbortController(), b = new AbortController();
  const first = expect(host.readModel.open(key, a.signal)).rejects.toMatchObject(unavailable);
  const second = host.readModel.open(key, b.signal);
  host.publish({ state: "rebuilding" });
  requests.length = 0;
  host.reopen();
  const frames: ModelFrame[] = [];
  let broken = true;
  const replica = createModelReplica({ database, history: database, emit: frame => {
    frames.push(frame);
    host.publish(frame);
  },
    queueView: () => {
      if (broken) throw new Error("day unavailable");
      return { value: "recovered", partial: true };
    } });
  const deliver = () => {
    const request = requests.shift();
    if (!request) throw new Error("expected a model request");
    replica.request(request);
    return request;
  };
  expect(deliver()).toMatchObject({ kind: "model-open", key, reopen: 1, request: 3 });
  expect(replica.step()).toBe(true);
  expect(replica.step()).toBe(false);
  expect(frames.at(-1)).toMatchObject({ acknowledged: 3, failed: [{ key, state: "refused" }] });
  await first;
  broken = false;
  expect(deliver()).toMatchObject({ kind: "model-open", key, reopen: 2, request: 4 });
  expect(replica.step()).toBe(false);
  await expect(second).resolves.toBe('"recovered"');
  const replay = frames.at(-1);
  if (replay?.state !== "live") throw new Error("expected live replay frame");
  expect(replay.views).toContainEqual(expect.objectContaining({ key, pinned: true }));
  b.abort();
  expect(deliver()).toMatchObject({ kind: "model-release", key, openId: 2 });
  expect(replica.step()).toBe(false);
  expect(frames.at(-1)).toMatchObject({ removed: [key] });
  expect(host.readModel.body(key)).toBeUndefined();
});

it("refuses a lifecycle pin without displacing active run pins or notifications", async () => {
  const database = await databaseFor("model-lifecycle-budget");
  const run = runRecordOf({ seed: 76 });
  claimRun(database, run, systemClock.now().toISOString());
  const keys = [`run-detail:${run.envelope.runId}`, `run-panel:${run.envelope.runId}`, "notifications"] as const;
  const measured = lane(database);
  measured.settle();
  const expected = keys.map(key => measured.host.readModel.body(key));
  const limit = expected.reduce((sum, body) => sum + Buffer.byteLength(body?.body ?? ""), 0);
  const { host, frames, settle } = lane(database, { limit });
  const owner = new AbortController();
  const notices = host.readModel.open("notifications", owner.signal);
  const refused = expect(host.readModel.open("lifecycle", owner.signal)).rejects.toMatchObject(unavailable);
  settle();
  await refused;
  expect(await notices).toBe(expected[2]?.body);
  expect(keys.map(key => host.readModel.body(key))).toEqual(expected);
  expect(frames.every(frame => frame.state === "live")).toBe(true);
  owner.abort();
  settle();
});

it("refuses an oversized first lifecycle open at the replica before sending the frame", async () => {
  const database = await databaseFor("model-first-pin");
  const { frames, host, settle } = lane(database, { limit: 8 });
  const opened = expect(host.readModel.open("lifecycle", AbortSignal.timeout(5_000))).rejects.toMatchObject(unavailable);
  settle();
  await opened;
  expect(frames.map(frame => frame.state)).toEqual(["live"]);
});

it("refuses an unavailable archived detail while serving the independent lifecycle body", async () => {
  const database = await databaseFor("model-archive-refusal");
  const run = runRecordOf({ seed: 77 });
  const history = databaseOf(database, { authority: { runs: { listPage: () => [run], get: () => undefined } } });
  const { frames, host, settle } = lane(database, { history });
  settle();
  const before = host.readModel.body("lifecycle");
  const owner = new AbortController();
  const detail = expect(host.readModel.open(`run-detail:${run.envelope.runId}`, owner.signal)).rejects.toMatchObject(unavailable);
  const lifecycle = host.readModel.open("lifecycle", owner.signal);
  settle();
  await detail;
  expect(await lifecycle).toBe(before?.body);
  expect(host.readModel.body("lifecycle")).toEqual(before);
  expect(frames.every(frame => frame.state === "live")).toBe(true);
  owner.abort();
  settle();
});

it.each([10, 266, 522])("recovers the replica on archived read I/O failure %i", async errcode => {
  const database = await databaseFor("model-archive-io");
  const run = runRecordOf({ seed: 78 });
  const error = Object.assign(new Error("read failed"), errcode === 522 ? { errcode } : { code: "ERR_SQLITE_ERROR", errcode });
  const get = () => { throw errcode === 10 ? error : new Error("archive lookup failed", { cause: error }); };
  const history = databaseOf(database, { authority: { runs: { listPage: () => [run], get } } });
  const { frames, host, settle } = lane(database, { history });
  settle();
  const detail = expect(host.readModel.open(`run-detail:${run.envelope.runId}`, AbortSignal.timeout(5_000))).rejects.toMatchObject(unavailable);
  settle();
  await detail;
  expect(frames.map(frame => frame.state)).toEqual(["live", "rebuilding", "degraded"]);
  expect(host.readModel.body("lifecycle")).toBeUndefined();
});

it("limits a peer rename to run readers and refreshes all readers of admission", async () => {
  const world = createCommandKernelTestWorld();
  const writer = await world.createHarness();
  cleanups.push(async () => {
    writer.database.close();
    for (const profile of world.profiles) await profile.close();
  });
  const profile = world.profiles[0];
  if (profile === undefined) throw new Error("missing kernel profile");
  const plan = world.createPlan(writer, world.rejectActiveDescriptor, ["10800000"]);
  const id = singleAppliedRunId(writer.kernel.execute(world.startCommand(plan)));
  const run = writer.database.authority.runs.get(id);
  if (run === undefined) throw new Error("missing started run");
  using reader = AuthorityDatabase.open({ path: profile.path, migrationOwner: "model-journal-peer", busyTimeoutMs: 250 });
  const render = vi.fn<QueueView>(({ entities, key, queue }) => ({ value: {
    name: key.startsWith("queue-day:2026-07-31") ? entities.runs.get(id)?.run.displayName : undefined,
    admission: queue && entities.globals.application.admission,
  } }));
  const { host: { readModel }, settle } = lane(reader, { queueView: render });
  const keys = ["queue-day:2026-07-31", "queue-day:2026-07-31:rows", "queue-day:2026-06-20", "queue-day:2026-06-20:rows"] as const;
  const owner = new AbortController();
  const opens = keys.map(key => readModel.open(key, owner.signal));
  settle();
  await Promise.all(opens);
  const historical = keys.slice(2).map(key => readModel.body(key));
  render.mockClear();
  const rename = world.runCommand("rename", id, run.version, { payload: { displayName: "Updated title" } });
  expect(writer.kernel.execute(rename).state).toBe("applied");
  const seq = writer.database.changes.capturedChangeKey().changeLogSeq;
  settle();
  expect(render.mock.calls.map(([input]) => input.key).sort()).toEqual(keys.slice(0, 2));
  expect(readModel.body(keys[0])).toMatchObject({ seq, body: JSON.stringify({ name: "Updated title" }) });
  expect(keys.slice(2).map(key => readModel.body(key))).toEqual(historical);
  const shared = readModel.open(keys[0], owner.signal, { revision: 1, facts: "{}" });
  settle();
  await shared;
  render.mockClear();
  const runtime = writer.database.authority.runtimeConfig.get();
  if (runtime === undefined) throw new Error("missing runtime");
  writer.database.authority.runs.holdAdmission({ commandId: world.nextCommandId(), runtimeGeneration: runtime.generation, reason: "shutdown" });
  settle();
  expect(render.mock.calls.map(([input]) => input.key).sort()).toEqual([...keys].sort());
  owner.abort();
  settle();
});

it("rejects only the unreadable Queue day and removes its previously published body", async () => {
  const database = await databaseFor("read-model-day-failure");
  let broken = false;
  const bad = "queue-day:2026-09-08", good = "queue-day:2026-09-09";
  const { host: { readModel }, settle, frames } = lane(database, { queueView: ({ key }) => {
    if (broken && key === bad) throw new Error("unreadable enrichment");
    return { value: key };
  } });
  const owner = new AbortController();
  const first = readModel.open(bad, owner.signal);
  settle();
  expect(await first).toBe(JSON.stringify(bad));
  const before = readModel.position();
  broken = true;
  const failed = expect(readModel.open(bad, owner.signal)).rejects.toMatchObject({ code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
  const healthy = readModel.open(good, owner.signal);
  const live = readModel.open("lifecycle", owner.signal);
  settle();
  await failed;
  expect(await healthy).toBe(JSON.stringify(good));
  expect(await live).toBe(readModel.body("lifecycle")?.body);
  expect(readModel.body(bad)).toBeUndefined();
  expect(readModel.position()).toEqual(before);
  expect(frames.every(frame => frame.state === "live")).toBe(true);
  broken = false;
  const retry = readModel.open(bad, owner.signal);
  settle();
  expect(await retry).toBe(JSON.stringify(bad));
  owner.abort();
  settle();
});

it("retries a changed authority snapshot before publishing the Queue view", async () => {
  const database = await databaseFor("read-model-queue-snapshot");
  let attempts = 0;
  const { host: { readModel }, settle } = lane(database, { queueView: () => {
    if (++attempts === 1) throw new AuthoritySnapshotChangedError();
    return { value: "current" };
  } });
  const owner = new AbortController();
  const result = readModel.open("queue-day:2026-09-09", owner.signal);
  settle();
  expect(await result).toBe(JSON.stringify("current"));
  expect(attempts).toBe(2);
  owner.abort();
  settle();
});

it.each(["startup", "refresh"])("isolates a publication decoding error during %s", async phase => {
  const { database, entries, readTable } = runViewSource([]);
  let broken = phase === "startup";
  const list = vi.fn(() => {
    readTable("notifications");
    if (broken) throw new Error("invalid publication");
    return [];
  });
  Object.assign(database.authority.notificationPublications, { list });
  const { host: { readModel }, settle, frames } = lane(database);
  const signal = AbortSignal.timeout(5_000);
  if (!broken) {
    const first = readModel.open("notifications", signal);
    settle();
    await first;
    const cached = readModel.open("notifications", signal);
    settle();
    expect(await cached).toEqual(await first);
    expect(list).toHaveBeenCalledTimes(1);
    broken = true;
    entries.push({ seq: 1, table: "notifications", op: "update", rowKey: ["notice"], keys: [] });
  }
  const failed = expect(readModel.open("notifications", signal)).rejects.toMatchObject(unavailable);
  const lifecycle = readModel.open("lifecycle", signal);
  const queue = readModel.open("queue-day:2026-09-09", signal);
  settle();
  await failed;
  expect(await lifecycle).toBe(readModel.body("lifecycle")?.body);
  expect(await queue).toBe("[]");
  expect(readModel.body("notifications")).toBeUndefined();
  expect(frames.every(frame => frame.state === "live")).toBe(true);
  broken = false;
  const retry = readModel.open("notifications", signal);
  settle();
  expect(JSON.parse(await retry)).toMatchObject({ observations: [], publicationSeq: entries.length });
  expect(list).toHaveBeenCalledTimes(phase === "startup" ? 2 : 3);
});

it("leaves a publication source failure to replica recovery only when notifications are registered", () => {
  const { database } = runViewSource([]);
  const list = vi.fn(() => { throw Object.assign(new Error("source unavailable"), { code: "ERR_SQLITE_ERROR" }); });
  Object.assign(database.authority.notificationPublications, { list });
  const replica = createModelReplica({ database, history: database, emit() {} });
  replica.step();
  replica.step();
  expect(list).not.toHaveBeenCalled();
  const { settle, frames } = lane(database);
  settle();
  expect(list).toHaveBeenCalledOnce();
  expect(frames.at(-1)?.state).toBe("degraded");
});
