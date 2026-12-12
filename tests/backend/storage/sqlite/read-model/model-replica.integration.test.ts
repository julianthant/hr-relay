import { afterEach, expect, it } from "vitest";
import { systemClock } from "../../../../../src/rules/time/clock.js";
import type { ModelFrame } from "../../../../../src/backend/storage/sqlite/read-model/model-protocol.js";
import { createModelReplica } from "../../../../../src/backend/storage/sqlite/read-model/model-replica.js";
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
  expect(deliver().failed).toContainEqual({ key, state: "refused", ...unavailable });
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
