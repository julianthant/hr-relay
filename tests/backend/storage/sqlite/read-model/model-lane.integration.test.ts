import { once } from "node:events";
import { claimRun, databaseOf, lane } from "../../../../support/helpers/backend/model-replica.js";
import type { QueueView } from "../../../../../src/backend/storage/sqlite/read-model/model-views.js";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { createQueueView } from "../../../../../src/backend/app/composition/dashboard/queue.js";
import { readQueueDay } from "../../../../../src/backend/runs/projections/read-model/queue-view.js";
import * as backendEntry from "../../../../../src/backend/app/host/backend-entry.js";
import { createApplicationLifecycle } from "../../../../../src/backend/runs/lifecycle/application-lifecycle.js";
import { createDashboardReadHost } from "../../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { systemClock } from "../../../../../src/rules/time/clock.js";
import { AuthoritySnapshotChangedError } from "../../../../../src/backend/storage/sqlite/authority-errors.js";
import type { AuthorityDatabase as Database } from "../../../../../src/backend/storage/sqlite/authority-database.js";
import { testProcessImport } from "../../../../support/compiled-process.js";
import { admitFixtureSlot, testRunService } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { openBoundDatabaseFixture } from "../../../../support/helpers/admission-fixture.js";
import { CONFIG_SNAPSHOT } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { AuthorityDatabase } from "../../../../support/helpers/synthetic-storage-admission.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function waitForStartup(lanes: Promise<void>, model: Promise<void>, signal: AbortSignal) {
  signal.throwIfAborted();
  await Promise.race([Promise.all([lanes, model]), once(signal, "abort")]);
  signal.throwIfAborted();
}

it("rejects stalled navigation when the model is live and the startup deadline expires", async () => {
  const deadline = new AbortController();
  const navigation = Promise.withResolvers<void>();
  const startup = waitForStartup(navigation.promise, Promise.resolve(), deadline.signal);
  deadline.abort();
  await expect(startup).rejects.toBe(deadline.signal.reason);
});

async function start() {
  const f = await openBoundDatabaseFixture("read-model");
  cleanups.push(() => f.close());
  f.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  const peer = AuthorityDatabase.open({ path: f.path, migrationOwner: "read-model-peer", busyTimeoutMs: 250 });
  cleanups.push(() => peer.close());
  const argv = backendEntry.workerExecArgv().map((arg, index, args) => args[index - 1] === "--import" ? testProcessImport() : arg);
  const loader = vi.spyOn(backendEntry, "workerExecArgv").mockReturnValue(argv);
  cleanups.push(() => { loader.mockRestore(); });
  const lanes = createDashboardReadHost({ admission: f.profile.admission, database: f.database, clock: systemClock, lanes: ["navigation", "model"], start: "parallel" });
  cleanups.push(() => lanes.close());
  const model = lanes.model;
  if (model === undefined) throw new Error("fixture missing model lane");
  const ready = AbortSignal.timeout(5_000);
  await waitForStartup(lanes.ready, model.whenAt(0, ready), ready);
  expect(model.position().state).toBe("live");
  expect(lanes.status().restarts).toBe(0);
  return { ...f, peer, model, pulse: () => lanes.refreshModel?.() };
}

it("applies peer commits and resolves the writer's barrier after the commit callback", async () => {
  const { database, peer, model } = await start();
  const run = runRecordOf({ seed: 21 });
  const key = `run-detail:${run.envelope.runId}` as const;
  const signal = AbortSignal.timeout(5_000);
  expect(await model.open(key, signal)).toBe("null");
  peer.authority.runs.enqueue(run);
  const peerSeq = peer.changes.capturedChangeKey().changeLogSeq;
  await vi.waitFor(() => expect(model.body(key)?.seq).toBe(peerSeq));
  expect(JSON.parse(model.body(key)?.body ?? "null")).toMatchObject({ run: { envelope: { runId: run.envelope.runId } } });

  const own = runRecordOf({ seed: 22 });
  const order: string[] = [];
  let waiting: Promise<void> | undefined, ownSeq = 0;
  database.withAuthorityTransaction(repositories => {
    repositories.runs.enqueue(own);
    ownSeq = database.changes.capturedChangeKey().changeLogSeq;
    expect(model.position().seq).toBeLessThan(ownSeq);
    waiting = model.whenAt(ownSeq, signal).then(() => { order.push("model"); });
    database.afterAuthorityCommit(() => {
      expect(database.hasOpenTransaction()).toBe(false);
      order.push("commit");
    });
  });
  await waiting;
  expect(order).toEqual(["commit", "model"]);
  expect(model.position().seq).toBeGreaterThanOrEqual(ownSeq);
  expect(JSON.parse(await model.open(`run-detail:${own.envelope.runId}`, signal))).toMatchObject({ run: { envelope: { runId: own.envelope.runId } } });
});

it("advances the model generation when a committed schema cookie moves", async () => {
  const { path, model, pulse } = await start();
  const generation = model.position().generation;
  using raw = new DatabaseSync(path, { defensive: false });
  const cookie = raw.prepare("PRAGMA schema_version").get()?.schema_version;
  if (typeof cookie !== "number") throw new Error("fixture missing schema cookie");
  raw.exec(`PRAGMA schema_version=${String(cookie + 1)}`);
  expect(raw.prepare("PRAGMA schema_version").get()?.schema_version).toBe(cookie + 1);
  pulse();
  await vi.waitFor(() => expect(model.position()).toMatchObject({ state: "live", generation: generation + 1 }));
});

it.each(["gap", "pruned"])("rebuilds every body after a %s change-log cursor", async kind => {
  const { model, path, pulse } = await start();
  const before = model.position();
  const read = AbortSignal.timeout(5_000);
  await model.open("lifecycle", read);
  using raw = new DatabaseSync(path);
  raw.exec("BEGIN IMMEDIATE");
  const entry = raw.prepare("INSERT INTO authority_changes(table_name,row_key,op,keys_json) VALUES('auth_leases','[\"seed\"]','delete','[]')");
  entry.run();
  entry.run();
  entry.run();
  raw.prepare(kind === "gap" ? "DELETE FROM authority_changes WHERE seq=?" : "DELETE FROM authority_changes WHERE seq<=?").run(before.seq + (kind === "gap" ? 2 : 1));
  if (kind === "pruned") expect(raw.prepare("SELECT MIN(seq) AS floor FROM authority_changes").get()?.floor).toBe(before.seq + 2);
  raw.exec("COMMIT");
  pulse();
  await vi.waitFor(() => expect(model.position()).toMatchObject({ state: "live", generation: before.generation + 1, seq: before.seq + 3 }));
  expect(model.body("lifecycle")?.generation).toBe(before.generation + 1);
});

it("drops published bodies when a corrupt entry prevents the rebuild from proving its image", async () => {
  const { model, path, pulse } = await start();
  const before = model.position();
  using raw = new DatabaseSync(path);
  raw.prepare("INSERT INTO authority_changes(table_name,row_key,op,keys_json) VALUES('auth_leases','[\"seed\"]','delete','[42]')").run();
  pulse();
  await vi.waitFor(() => expect(model.position()).toMatchObject({ generation: before.generation + 1, state: "degraded" }));
  expect(model.body("lifecycle")).toBeUndefined();
  await expect(model.open("lifecycle", AbortSignal.timeout(5_000))).rejects.toMatchObject({ code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
});

it("advances the model generation after the authority generation resets", async () => {
  const { database, model, path, pulse } = await start();
  const before = model.position(), authority = database.getMeta().authorityGeneration;
  expect(authority).toBeGreaterThan(0);
  using raw = new DatabaseSync(path);
  raw.prepare(`UPDATE database_states SET authority_generation=?,
    search_generation=CASE WHEN search_state='ready' THEN ? ELSE NULL END WHERE id=1`).run(authority - 1, authority - 1);
  pulse();
  await vi.waitFor(() => expect(model.position()).toMatchObject({ generation: before.generation + 1, state: "live", seq: before.seq }));
});

function countingAuthority(authority: Database["authority"], reads: string[]) {
  return new Proxy({}, { get(_, family) {
    const repository: unknown = Reflect.get(authority, family, authority);
    if (typeof repository !== "object" || repository === null) return repository;
    return new Proxy({}, { get(__, method) {
      const inner = repository;
      const value: unknown = Reflect.get(inner, method, inner);
      if (typeof value !== "function") return value;
      return (...args: unknown[]): unknown => {
        reads.push(`${String(family)}.${String(method)}`);
        const result: unknown = Reflect.apply(value, inner, args);
        return result;
      };
    } });
  } });
}

const nextTurn = () => new Promise<void>(resolve => { setImmediate(resolve); });

async function fixture(name: string) {
  const f = await openBoundDatabaseFixture(name);
  cleanups.push(() => f.close());
  f.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  return f;
}

it("keeps a queue day read on main when the lane evicts the colder day", async () => {
  const f = await fixture("read-model-day-lru");
  const { host: { readModel }, settle } = lane(f.database, { limit: 4 });
  settle();
  for (const key of ["queue-day:a", "queue-day:b"] as const) {
    const owner = new AbortController();
    const reading = readModel.open(key, owner.signal);
    settle();
    expect(await reading).toBe("[]");
    owner.abort();
    settle();
  }
  expect(readModel.body("queue-day:a")?.body).toBe("[]");
  const third = readModel.open("queue-day:c", AbortSignal.timeout(5_000));
  settle();
  expect(await third).toBe("[]");
  expect(readModel.body("queue-day:a")?.body).toBe("[]");
  expect(readModel.body("queue-day:b")).toBeUndefined();
  expect(readModel.body("queue-day:c")?.body).toBe("[]");
});

it("evicts unpinned bodies in the lane while keeping an open run body", async () => {
  const f = await fixture("read-model-lru");
  const { host, replica, settle } = lane(f.database, { limit: 100 });
  settle();
  const pinned = "run-detail:pinned";
  const signal = AbortSignal.timeout(5_000);
  const body = host.readModel.open(pinned, signal);
  replica.step();
  expect(await body).toBe("null");
  const first = "queue-day:example-0";
  for (let index = 0; index < 60; index += 1) {
    const owner = new AbortController();
    const reading = host.readModel.open(`queue-day:example-${String(index)}`, owner.signal);
    replica.step();
    expect(await reading).toBe("[]");
    owner.abort();
    replica.step();
  }
  expect(host.readModel.body(first)).toBeUndefined();
  expect(host.readModel.body(pinned)?.body).toBe("null");
});

it("keeps a claimed run's body pinned in the lane and on main without an open", async () => {
  const f = await fixture("read-model-claimed");
  const run = runRecordOf({ seed: 31 });
  expect(claimRun(f.database, run, new Date().toISOString())).toBeDefined();
  const key = `run-detail:${run.envelope.runId}` as const;
  const measured = lane(f.database);
  measured.settle();
  const held = measured.host.readModel.body(key);
  const pinnedBytes = [key, `run-panel:${run.envelope.runId}` as const].reduce((total, view) => total + Buffer.byteLength(measured.host.readModel.body(view)?.body ?? ""), 0);
  const { host, replica, settle } = lane(f.database, { limit: pinnedBytes + 100 });
  settle();
  expect(host.readModel.body(key)?.body).toBe(held?.body);
  expect(JSON.parse(held?.body ?? "null")).toMatchObject({ run: { envelope: { runId: run.envelope.runId } } });
  for (let index = 0; index < 60; index += 1) {
    const owner = new AbortController();
    const reading = host.readModel.open(`queue-day:example-${String(index)}`, owner.signal);
    replica.step();
    await reading;
    owner.abort();
    replica.step();
  }
  expect(host.readModel.body("queue-day:example-0")).toBeUndefined();
  expect(host.readModel.body(key)?.body).toBe(held?.body);
});

it("reports degraded when the host cannot hold the first publication admitted by the replica", async () => {
  const f = await fixture("read-model-first-publication");
  const { frames, host, replica } = lane(f.database, { hostLimit: 8 });
  const opened = host.readModel.open("lifecycle", AbortSignal.timeout(5_000));
  let steps = 0;
  while (replica.step() && steps < 50) steps += 1;
  const detail: unknown = expect.stringMatching(/^Error/u);
  expect(frames.at(-1)).toEqual({ state: "degraded", cause: { detail } });
  expect(frames.filter(({ state }) => state === "rebuilding")).toHaveLength(0);
  await expect(opened).rejects.toMatchObject({ code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
});

it("degrades a rebuild whose source stays more than a page ahead past the deadline", async () => {
  const f = await fixture("read-model-catch-up-deadline");
  let now = 0;
  const { frames, host, replica } = lane(f.database, { clock: { monotonicMs: () => now } });
  expect(replica.step()).toBe(true);
  using writer = new DatabaseSync(f.path);
  const entry = writer.prepare(`INSERT INTO authority_changes(table_name,row_key,op,keys_json) VALUES('auth_leases','["seed"]','delete','[]')`);
  const opened = host.readModel.open("lifecycle", AbortSignal.timeout(5_000));
  for (const elapsed of [0, 60_000]) {
    const before = f.database.changes.capturedChangeKey().changeLogSeq;
    writer.exec("BEGIN IMMEDIATE");
    for (let index = 0; index < 1_501; index += 1) entry.run();
    writer.exec("COMMIT");
    expect(f.database.changes.capturedChangeKey().changeLogSeq - before).toBe(1_501);
    now = elapsed;
    expect(replica.step()).toBe(true);
  }
  now = 120_000;
  expect(replica.step()).toBe(false);
  expect(frames).toEqual([{ state: "degraded", cause: { detail: "rebuild-deadline-exceeded" } }]);
  await expect(opened).rejects.toMatchObject({ name: "DashboardReadModelError", code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
});

it("retries a history snapshot that moved during the rebuild instead of degrading", async () => {
  const f = await fixture("read-model-snapshot-moved");
  let moves = 2;
  const history = databaseOf(f.database, { before: () => { if (moves > 0) { moves -= 1; throw new AuthoritySnapshotChangedError(); } } });
  const { frames, host, settle } = lane(f.database, { history });
  settle();
  expect(moves).toBe(0);
  expect(frames.map(({ state }) => state)).not.toContain("degraded");
  expect(host.readModel.position().state).toBe("live");
});

it("publishes a history view after an ordinary commit moves the source without a cold reload", async () => {
  const f = await fixture("read-model-history-moved");
  let commit: (() => void) | undefined;
  const history = databaseOf(f.database, { before: () => { const write = commit; commit = undefined; write?.(); } });
  const { frames, host, replica, settle } = lane(f.database, { history });
  settle();
  const live = frames.length, run = runRecordOf({ seed: 41 });
  commit = () => { f.database.authority.runs.enqueue(run); };
  const opened = host.readModel.open("startup:0", AbortSignal.timeout(5_000));
  settle();
  expect(commit).toBeUndefined();
  expect(frames.slice(live).map(({ state }) => state)).not.toContain("rebuilding");
  expect(JSON.parse(await opened)).toMatchObject({ runs: [{ envelope: { runId: run.envelope.runId } }] });
  expect(replica.step()).toBe(false);
});

it("refreshes a keyless lease change from the lease table alone", async () => {
  const f = await fixture("read-model-lease-refresh");
  let cold = true;
  const refusing = databaseOf(f.database, { dashboard: { readApplicationActivity: (scope?: string) => {
    if (cold && scope === "write-intents") return f.database.dashboard.readApplicationActivity(scope);
    if (scope !== "duo-leases") throw new Error("fixture-broad-activity-read");
    return f.database.dashboard.readApplicationActivity(scope);
  } } });
  const { frames, host, settle } = lane(refusing);
  const lifecycle = host.readModel.open("lifecycle", AbortSignal.timeout(5_000));
  settle();
  await lifecycle;
  cold = false;
  const now = new Date().toISOString();
  f.database.withAuthorityTransaction(repositories => {
    const { workerId } = admitFixtureSlot(repositories, "person-lookup", 1, now);
    expect(repositories.duoCeremonyLeases.acquire({ credentialKey: "a".repeat(64), workerId, system: "ucpath", now, ttlMs: 5_000 }).state).toBe("acquired");
  });
  settle();
  expect(frames.map(({ state }) => state)).not.toContain("degraded");
  expect(JSON.parse(host.readModel.body("lifecycle")?.body ?? "null")).toMatchObject({ busy: true });
  expect(host.readModel.body("lifecycle")?.body).not.toContain("a".repeat(64));
});

it("withholds a cached history view whose source moves under a second open until the retry publishes", async () => {
  const f = await fixture("read-model-history-cached");
  let commit: (() => void) | undefined;
  const history = databaseOf(f.database, { before: () => { const write = commit; commit = undefined; write?.(); } });
  const { host, replica, settle } = lane(f.database, { history });
  settle();
  const held = new AbortController();
  const first = host.readModel.open("startup:0", held.signal);
  settle();
  await first;
  const earlier = runRecordOf({ seed: 51 }), later = runRecordOf({ seed: 52 });
  f.database.authority.runs.enqueue(earlier);
  settle();
  expect(JSON.parse(host.readModel.body("startup:0")?.body ?? "null")).toMatchObject({ runs: [{ envelope: { runId: earlier.envelope.runId } }] });
  commit = () => { f.database.authority.runs.enqueue(later); };
  const settled = vi.fn();
  const second = host.readModel.open("startup:0", AbortSignal.timeout(5_000)).then(body => { settled(); return body; });
  replica.step();
  await nextTurn();
  expect(commit).toBeUndefined();
  expect(settled).not.toHaveBeenCalled();
  expect(host.readModel.body("startup:0")).toBeUndefined();
  settle();
  const page = z.object({ runs: z.array(z.object({ envelope: z.object({ runId: z.string() }) })) }).parse(JSON.parse(await second));
  expect(page.runs.map(({ envelope }) => envelope.runId)).toContain(later.envelope.runId);
  held.abort();
});

it("releases an old pin before charging a new one near the byte ceiling", async () => {
  const f = await fixture("read-model-pin-order");
  const runs = [runRecordOf({ seed: 61 }), runRecordOf({ seed: 62 })];
  for (const run of runs) f.database.authority.runs.enqueue(run);
  const [keyA, keyB] = runs.map(run => `run-detail:${run.envelope.runId}` as const);
  if (keyA === undefined || keyB === undefined) throw new Error("fixture runs missing");
  const measured = lane(f.database);
  measured.settle();
  const sizes: number[] = [];
  for (const key of [keyA, keyB]) {
    const owner = new AbortController(), opened = measured.host.readModel.open(key, owner.signal);
    measured.settle();
    sizes.push(Buffer.byteLength(await opened));
    owner.abort();
  }
  const [sizeA = 0, sizeB = 0] = sizes;
  const { frames, host, settle } = lane(f.database, { limit: sizeA + sizeB - 1 });
  settle();
  const ownerA = new AbortController(), openedA = host.readModel.open(keyA, ownerA.signal);
  settle();
  await openedA;
  const live = frames.length;
  const openedB = host.readModel.open(keyB, AbortSignal.timeout(5_000));
  ownerA.abort();
  settle();
  expect(JSON.parse(await openedB)).toMatchObject({ run: { envelope: { runId: runs[1]?.envelope.runId } } });
  expect(frames.slice(live).map(({ state }) => state)).not.toContain("rebuilding");
  expect(frames.slice(live).map(({ state }) => state)).not.toContain("degraded");
});

it("rereads only the run row for a heartbeat-only update", async () => {
  const f = await fixture("read-model-heartbeat");
  const run = runRecordOf({ seed: 71 });
  const claim = claimRun(f.database, run, new Date().toISOString());
  const reads: string[] = [];
  const { host, settle } = lane(databaseOf(f.database, { authority: countingAuthority(f.database.authority, reads) }));
  settle();
  expect(host.readModel.body(`run-detail:${run.envelope.runId}`)).toBeDefined();
  reads.length = 0;
  const renewed = f.database.authority.runs.renewClaim({ runId: run.envelope.runId,
    claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration }, now: new Date(Date.now() + 1_000).toISOString() });
  expect(renewed.state).toBe("renewed");
  settle();
  expect(reads).toEqual(["runs.get"]);
  expect(JSON.parse(host.readModel.body(`run-detail:${run.envelope.runId}`)?.body ?? "null")).toMatchObject({ run: { version: renewed.state === "renewed" ? renewed.run.version : -1 } });
});

const queueDay = "2026-09-09";
const queueKey = "queue-day:2026-09-09";
const processInput = { revision: 1, facts: { workers: [], startupPending: [] } };

it("keeps the Queue body position through release after an unrelated commit and refreshes for the newer minimum", async () => {
  const f = await fixture("read-model-day-position");
  const { host: { readModel }, settle } = lane(f.database, { queueView: createQueueView(f.database, f.stateRoot) });
  const owner = new AbortController();
  const opened = readModel.open(queueKey, owner.signal, { revision: 1, facts: JSON.stringify(processInput.facts) });
  settle();
  const first = readModel.position().seq;
  const lifecycle = readModel.body("lifecycle");
  expect(JSON.parse(await opened)).toMatchObject({ f: { position: first } });
  const at = systemClock.now().toISOString();
  f.database.withAuthorityTransaction(repos => repos.notificationHealth.put({ concern: "disk-space", active: false,
    occurrence: 1, observedAt: at, createdAt: at, samples: [] }));
  settle();
  const next = readModel.position().seq;
  expect(next).toBeGreaterThan(first);
  owner.abort();
  settle();
  expect(readModel.body(queueKey)?.seq).toBe(first);
  const followup = readQueueDay(readModel, queueDay, { minimumSeq: next, monthCountsFollowup: true }, processInput);
  settle();
  expect(JSON.parse((await followup).body)).toMatchObject({ f: { position: next } });
  expect(readModel.body(queueKey)?.seq).toBe(next);
  expect(readModel.body("lifecycle")).toEqual(lifecycle);
  expect(readModel.position().state).toBe("live");
  settle();
});

it("retries a failed worker card beside a healthy sibling without a commit or process change", async () => {
  const f = await fixture("read-model-day-card");
  const at = systemClock.now().toISOString();
  const [one, two] = f.database.withAuthorityTransaction(repos => [
    admitFixtureSlot(repos, "person-lookup", 1, at), admitFixtureSlot(repos, "person-lookup", 2, at),
  ] as const);
  const { host: { readModel }, settle } = lane(f.database, { queueView: createQueueView(f.database, f.stateRoot) });
  const leases = vi.spyOn(f.database.custody, "heldDuoLeases").mockImplementation(id => {
    if (id === one.workerId) throw new Error("worker-card-unavailable");
    return [];
  });
  const read = async () => {
    const pending = readQueueDay(readModel, queueDay, {}, processInput);
    settle();
    const result = await pending;
    settle();
    expect(result.current()).toBe(true);
    expect(result.processRevision).toBe(processInput.revision);
    return z.object({ d: z.object({ workerCards: z.array(z.object({ workerId: z.string() })),
      unavailableWorkerCards: z.array(z.object({ workerId: z.string() })).optional() }) }).parse(JSON.parse(result.body)).d;
  };
  const partial = await read();
  expect(partial.workerCards).toEqual([{ workerId: two.workerId }]);
  expect(partial.unavailableWorkerCards).toEqual([{ workerId: one.workerId }]);
  const before = readModel.position();
  const other = readModel.body("lifecycle");
  expect(readModel.body(queueKey)).toBeUndefined();
  leases.mockRestore();
  const complete = await read();
  expect(readModel.body("lifecycle")).toEqual(other);
  expect(readModel.position().state).toBe("live");
  expect(complete.unavailableWorkerCards).toBeUndefined();
  expect(complete.workerCards.map(card => card.workerId).sort()).toEqual([one.workerId, two.workerId].sort());
  expect(readModel.position()).toEqual(before);
});

it("refuses a Queue pin beyond the remaining bytes without dropping the active run or reopening the refused day", async () => {
  const f = await fixture("read-model-queue-budget");
  const run = runRecordOf({ seed: 73 });
  claimRun(f.database, run, systemClock.now().toISOString());
  const detail = `run-detail:${run.envelope.runId}` as const;
  const panel = `run-panel:${run.envelope.runId}` as const;
  const measured = lane(f.database);
  measured.settle();
  const protectedViews = [detail, panel, "lifecycle", "notifications"] as const;
  const bytes = protectedViews.reduce((total, key) => total + Buffer.byteLength(measured.host.readModel.body(key)?.body ?? ""), 0);
  const render = vi.fn(() => ({ value: "x".repeat(bytes) }));
  const { host, settle, frames } = lane(f.database, { limit: bytes, queueView: render });
  const owner = new AbortController();
  const refused = expect(host.readModel.open(queueKey, owner.signal)).rejects.toMatchObject({ code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
  const lifecycle = host.readModel.open("lifecycle", owner.signal);
  settle();
  await refused;
  expect(await lifecycle).toBe(measured.host.readModel.body("lifecycle")?.body);
  expect(host.readModel.body(queueKey)).toBeUndefined();
  host.reopen();
  settle();
  expect(render).toHaveBeenCalledTimes(1);
  for (const key of protectedViews) expect(host.readModel.body(key)).toEqual(measured.host.readModel.body(key));
  expect(frames.every(frame => frame.state === "live")).toBe(true);
  owner.abort();
  settle();
});

it("refreshes Queue run reads, missing month members, related runs and shared slots", async () => {
  const f = await fixture("read-model-queue-dependencies");
  const peer = AuthorityDatabase.open({ path: f.path, migrationOwner: "queue-dependency-peer", busyTimeoutMs: 250 });
  cleanups.push(() => peer.close());
  const run = runRecordOf({ seed: 74, enqueuedAt: "2026-09-09T12:00:00.000Z" });
  const claim = claimRun(f.database, run, systemClock.now().toISOString());
  const next = runRecordOf({ seed: 75, enqueuedAt: "2026-09-10T12:00:00.000Z" });
  const render = vi.fn<QueueView>(({ key, seq, entities, queue }) => {
    const rows = key.startsWith(queueKey) || (queue && key === "queue-day:2026-08-10");
    const member = key === queueKey || key === "queue-day:2026-09-08";
    return { value: { f: { position: seq }, slots: entities.globals.slots.length,
      version: rows ? entities.runs.get(run.envelope.runId)?.run.version : undefined,
      included: member ? entities.runs.has(next.envelope.runId) : undefined } };
  });
  const { host: { readModel }, frames, settle } = lane(f.database, { queueView: render });
  const keys = [queueKey, "queue-day:2026-09-09:rows", "queue-day:2026-09-08", "queue-day:2026-09-08:rows",
    "queue-day:2026-08-10", "queue-day:2026-08-10:rows"] as const;
  const owner = new AbortController();
  const opened = keys.map(key => readModel.open(key, owner.signal));
  settle();
  await Promise.all(opened);
  const before = keys.map(key => readModel.body(key));
  const priorSeq = readModel.position().seq;
  render.mockClear();
  const renewed = peer.authority.runs.renewClaim({ runId: run.envelope.runId,
    claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration }, now: new Date(systemClock.nowMs() + 1_000).toISOString() });
  expect(renewed.state).toBe("renewed");
  const seq = peer.changes.capturedChangeKey().changeLogSeq;
  const entries = peer.withAuthorityReadSnapshot(() => peer.changes.readChangePage(priorSeq));
  expect(entries.map(entry => entry.table)).toEqual(expect.arrayContaining(["runs", "run_search"]));
  settle();
  expect(render.mock.calls.map(([input]) => input.key).sort()).toEqual(keys.slice(0, 2));
  expect(readModel.body(queueKey)?.seq).toBe(seq);
  expect(JSON.parse(readModel.body(queueKey)?.body ?? "null")).toMatchObject({ f: { position: seq }, included: false });
  expect(keys.slice(2).map(key => readModel.body(key))).toEqual(before.slice(2));
  render.mockClear();
  peer.authority.runs.enqueue(next);
  settle();
  expect(render.mock.calls.map(([input]) => input.key).sort()).toEqual([keys[2], keys[0]]);
  expect(JSON.parse(readModel.body(keys[2])?.body ?? "null")).toMatchObject({ included: true });
  const linked = readModel.open(keys[4], owner.signal, { revision: 1, facts: "{}" });
  settle();
  await linked;
  render.mockClear();
  if (renewed.state !== "renewed") throw new Error("expected a renewed claim");
  expect(peer.authority.runs.advanceRevision({ runId: run.envelope.runId, expectedVersion: renewed.run.version,
    now: new Date(systemClock.nowMs() + 2_000).toISOString() }).state).toBe("applied");
  settle();
  expect(render.mock.calls.map(([input]) => input.key).sort()).toEqual([keys[4], keys[0], keys[1]]);
  render.mockClear();
  peer.withAuthorityTransaction(repos => { admitFixtureSlot(repos, "person-lookup", 2, systemClock.now().toISOString()); });
  settle();
  expect(render.mock.calls.map(([input]) => input.key).sort()).toEqual([...keys].sort());
  expect(frames.every(frame => frame.state === "live")).toBe(true);
  owner.abort();
  settle();
});

it("serves peer lease acquisition and release at their committed sequences without BFF activity reads", async () => {
  const { database, peer, model } = await start();
  const reads = vi.spyOn(database.dashboard, "readApplicationActivity");
  cleanups.push(() => { reads.mockRestore(); });
  const lifecycle = createApplicationLifecycle({ database, model, requestQuit() {}, onFailure: error => { throw error; },
    updateHost: { pending: () => true, async install() { throw new Error("unexpected install"); } } });
  cleanups.push(lifecycle.dispose);
  expect((await lifecycle.snapshot()).update).toBe("pending");
  const now = new Date().toISOString();
  const lease = peer.withAuthorityTransaction(repositories => {
    const { workerId } = admitFixtureSlot(repositories, "person-lookup", 1, now);
    return repositories.duoCeremonyLeases.acquire({ credentialKey: "b".repeat(64), workerId, system: "ucpath", now, ttlMs: 5_000 });
  });
  if (lease.state !== "acquired") throw new Error("fixture lease unavailable");
  expect((await lifecycle.snapshot()).update).toBe("deferred");
  expect(model.body("lifecycle")?.seq).toBe(peer.changes.capturedChangeKey().changeLogSeq);
  await expect(lifecycle.installIdleUpdate()).rejects.toThrow("application-update-work-active");
  peer.authority.duoCeremonyLeases.release({ token: lease.token, now });
  expect((await lifecycle.snapshot()).update).toBe("pending");
  expect(model.body("lifecycle")?.seq).toBe(peer.changes.capturedChangeKey().changeLogSeq);
  const run = runRecordOf({ seed: 91 });
  peer.authority.runs.enqueue(run);
  const service = testRunService(peer, systemClock);
  const runId = run.envelope.runId;
  expect(service.pause({ runId, expectedVersion: run.version, commandId: "a1000000-0000-4000-8000-000000000042" }).state).toBe("applied");
  const paused = await lifecycle.snapshot();
  expect(paused.pause).toBe("paused");
  expect(paused.update).toBe("deferred");
  await expect(lifecycle.installIdleUpdate()).rejects.toThrow("application-update-work-active");
  expect(paused.targets).toMatchObject([{ runId, expectedVersion: run.version + 1, pause: { state: "paused" } }]);
  expect(model.body("lifecycle")?.seq).toBe(peer.changes.capturedChangeKey().changeLogSeq);
  expect(service.resumePaused({ runId, expectedVersion: run.version + 1, commandId: "a1000000-0000-4000-8000-000000000043" }).state).toBe("applied");
  const resumed = await lifecycle.snapshot();
  expect(resumed.pause).toBe("running");
  expect(resumed.update).toBe("deferred");
  await expect(lifecycle.installIdleUpdate()).rejects.toThrow("application-update-work-active");
  expect(peer.authority.runs.admission().state).toBe("open");
  expect(model.body("lifecycle")?.seq).toBe(peer.changes.capturedChangeKey().changeLogSeq);
  expect(reads).not.toHaveBeenCalled();
});
