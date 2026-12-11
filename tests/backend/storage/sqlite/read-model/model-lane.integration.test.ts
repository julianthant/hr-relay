import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { createDashboardReadHost } from "../../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { systemClock } from "../../../../../src/rules/time/clock.js";
import { runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { openBoundDatabaseFixture } from "../../../../support/helpers/admission-fixture.js";
import { CONFIG_SNAPSHOT } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { AuthorityDatabase } from "../../../../support/helpers/synthetic-storage-admission.js";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start() {
  const f = await openBoundDatabaseFixture("read-model");
  cleanups.push(() => f.close());
  f.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  const peer = AuthorityDatabase.open({ path: f.path, migrationOwner: "read-model-peer", busyTimeoutMs: 250 });
  cleanups.push(() => peer.close());
  const lanes = createDashboardReadHost({ admission: f.profile.admission, database: f.database, clock: systemClock, lanes: ["navigation", "model"] });
  cleanups.push(() => lanes.close());
  const model = lanes.model;
  if (model === undefined) throw new Error("fixture missing model lane");
  await model.whenAt(0, AbortSignal.timeout(5_000));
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
  const next = Promise.withResolvers<number>();
  database.withAuthorityTransaction(repositories => {
    repositories.runs.enqueue(own);
    const seq = database.changes.capturedChangeKey().changeLogSeq;
    expect(model.position().seq).toBeLessThan(seq);
    database.afterAuthorityCommit(() => {
      expect(database.hasOpenTransaction()).toBe(false);
      next.resolve(seq);
    });
  });
  const ownSeq = await next.promise;
  await model.whenAt(ownSeq, signal);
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

it.each(["gap", "pruned"])("rebuilds every body after a %s change-log interval", async kind => {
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
  raw.prepare("DELETE FROM authority_changes WHERE seq=?").run(before.seq + (kind === "gap" ? 2 : 1));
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

it("evicts unpinned bodies in the lane while keeping an open run body", async () => {
  const f = await openBoundDatabaseFixture("read-model-lru");
  cleanups.push(() => f.close());
  const { createModelReplica } = await import("../../../../../src/backend/storage/sqlite/read-model/model-replica.js");
  const { createReadModel } = await import("../../../../../src/backend/storage/sqlite/read-model/read-model.js");
  const host = createReadModel(request => { replica.request(request); });
  const replica = createModelReplica(f.database, f.database, host.publish, 100);
  expect(replica.step()).toBe(true);
  expect(replica.step()).toBe(false);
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
