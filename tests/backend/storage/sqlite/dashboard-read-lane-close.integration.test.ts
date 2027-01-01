import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { MessageChannel, Worker } from "node:worker_threads";
import { afterEach, it, vi } from "vitest";
import { z } from "zod";
import { activityLaneRead } from "../../../../src/backend/app/composition/dashboard/activity.js";
import { notificationView } from "../../../../src/backend/app/composition/dashboard/notification-model.js";
import { runModelLane } from "../../../../src/backend/storage/sqlite/read-model/model-lane.js";
import { workerExecArgv } from "../../../../src/backend/app/host/backend-entry.js";
import { closeReadLane, createLaneActivity, readLaneActivity } from "../../../../src/backend/storage/sqlite/dashboard-read-lane-close.js";
import { createDashboardReadHost } from "../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { prepareReadLaneStart, ReadLaneNameSchema } from "../../../../src/backend/storage/sqlite/read-lane-admission.js";
import { workerBootstrapEnvironment } from "../../../../src/models/config/secrets.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { LANE_IMPORT_BARRIER_SUFFIX, LANE_LAZY_ENTRY } from "../../../support/fixtures/backend/dashboard-lane-lazy-entry.js";
import { LANE_LOAD_ORDER_ENTRY, LANE_LOAD_ORDER_SUFFIX, LANE_STARTUP_READ_SUFFIX } from "../../../support/fixtures/backend/dashboard-lane-load-order.js";
import { LANE_READS_ENTRY, laneSleep } from "../../../support/fixtures/backend/dashboard-lane-reads.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { openBoundDatabaseFixture } from "../../../support/helpers/admission-fixture.js";
import { commitFixtureHealthObservation, notificationRecordOf, runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { runCloseInterleavings } from "../../../support/helpers/interleaving-harness.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function navigationLane(name: string, entry: URL) {
  const fixture = await openBoundDatabaseFixture(name);
  cleanups.push(() => fixture.close());
  const lanes = createDashboardReadHost({ admission: fixture.profile.admission, database: fixture.database, clock: systemClock, entry });
  cleanups.push(() => lanes.close());
  await lanes.ready;
  return { fixture, lanes };
}

it("names the lane and the work that outlived its graceful shutdown deadline", async () => {
  const { lanes } = await navigationLane("read-lane-close-named", LANE_READS_ENTRY);
  const outcome = lanes.read(laneSleep, { tag: "outlives", ms: 4_000 }).then(() => "answered", () => "refused");
  await delay(500);
  const forced: string[] = [];
  await lanes.close(error => { forced.push(error.message); });
  assert.equal(await outcome, "refused");
  assert.deepEqual(forced, ["dashboard read lane exceeded its graceful shutdown deadline: navigation (asked to close while read lane-sleep; at the deadline read lane-sleep)"]);
});

it("turns its event loop between loading the task registry and the activity module, so a close is not held behind both", async () => {
  const { fixture } = await navigationLane("read-lane-load-order", LANE_LOAD_ORDER_ENTRY);
  const log = fixture.path + LANE_LOAD_ORDER_SUFFIX;
  cleanups.push(() => { rmSync(log, { force: true }); });
  const loads = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => line.split(" ")) : [];
  for (let attempt = 0; attempt < 600 && loads().length < 2; attempt++) await delay(25);
  const [first, second] = loads();
  assert.deepEqual([first?.[0], second?.[0]], ["task-registry", "activity"]);
  assert.ok(Number(second?.[1]) > Number(first?.[1]), "the registry and the activity module loaded in one event-loop turn");
}, 60_000);

it("yields between the registry and Activity modules when a read is queued at startup", async () => {
  const fixture = await openBoundDatabaseFixture("read-lane-startup-activity");
  cleanups.push(() => fixture.close());
  const log = fixture.path + LANE_LOAD_ORDER_SUFFIX;
  cleanups.push(() => { rmSync(log, { force: true }); });
  const startupRead = { kind: "read", id: 1, beginSeq: 1, module: activityLaneRead.module, name: activityLaneRead.name, key: "activity",
    priority: activityLaneRead.priority, nowMs: systemClock.nowMs(), processRevision: null, processFacts: null,
    args: { signingKey: "a".repeat(64), request: { kind: "report", from: "2026-01-01", to: "2026-01-02" } } };
  writeFileSync(fixture.path + LANE_STARTUP_READ_SUFFIX, JSON.stringify(startupRead));
  cleanups.push(() => { rmSync(fixture.path + LANE_STARTUP_READ_SUFFIX, { force: true }); });
  const worker = new Worker(LANE_LOAD_ORDER_ENTRY, { workerData: {
    start: prepareReadLaneStart(fixture.profile.admission, fixture.database, "navigation"),
    activity: createLaneActivity(), gate: new Int32Array(new SharedArrayBuffer(12)), clock: "host",
  }, execArgv: workerExecArgv(), env: workerBootstrapEnvironment() });
  cleanups.push(() => worker.terminate());
  const replies: { kind: string }[] = [];
  worker.on("message", (reply: { kind: string }) => { replies.push(reply); });
  await vi.waitFor(() => assert.ok(replies.some(reply => reply.kind === "read" || reply.kind === "read-failed")), { timeout: 15_000 });
  const [first, second] = readFileSync(log, "utf8").trim().split("\n").map(line => line.split(" "));
  assert.deepEqual([first?.[0], second?.[0]], ["task-registry", "activity"]);
  assert.ok(Number(second?.[1]) > Number(first?.[1]), "the registry and the activity module loaded in one event-loop turn");
  assert.equal(replies.at(-1)?.kind, "read");
}, 60_000);

it("names a blocked module load after a checkpoint interrupted the pending import", async () => {
  const fixture = await openBoundDatabaseFixture("read-lane-checkpoint-import");
  cleanups.push(() => fixture.close());
  const barrier = fixture.path + LANE_IMPORT_BARRIER_SUFFIX;
  mkdirSync(barrier);
  cleanups.push(() => { rmSync(barrier, { recursive: true, force: true }); });
  const lanes = createDashboardReadHost({ admission: fixture.profile.admission, database: fixture.database, clock: systemClock,
    entry: LANE_LAZY_ENTRY, checkpoint: { thresholdBytes: 0 } });
  cleanups.push(() => lanes.close());
  await lanes.ready;
  await vi.waitFor(() => assert.ok(existsSync(join(barrier, "pending"))), { timeout: 5_000 });
  const before = lanes.status().checkpoints.length;
  commitFixtureHealthObservation(fixture.database, systemClock.now().toISOString());
  await vi.waitFor(() => assert.ok(lanes.status().checkpoints.length > before), { timeout: 5_000 });
  assert.equal(lanes.status().checkpoints.at(-1)?.busy, 0);
  writeFileSync(join(barrier, "release"), "");
  await vi.waitFor(() => assert.ok(existsSync(join(barrier, "blocked"))), { timeout: 5_000 });
  const forced: string[] = [];
  const closing = performance.now();
  await lanes.close(error => { forced.push(error.message); });
  assert.ok(performance.now() - closing < 2_000, "the loading lane outlived its graceful shutdown deadline");
  assert.deepEqual(forced, []);
}, 60_000);

it("keeps the module load visible when close overlaps the load or its checkpoint", async () => {
  await runCloseInterleavings(async hold => {
    const fixture = await openBoundDatabaseFixture("read-lane-checkpoint-close");
    const barrier = fixture.path + LANE_IMPORT_BARRIER_SUFFIX;
    const activity = createLaneActivity();
    const checkpointGate = 0;
    const lanes = ReadLaneNameSchema.options;
    const gate = new Int32Array(new SharedArrayBuffer((1 + lanes.length) * Int32Array.BYTES_PER_ELEMENT));
    const reader = 1 + lanes.indexOf("search");
    const exited = Promise.withResolvers<void>();
    let ready = false;
    let checkpoint: string | undefined;
    let worker: Worker | undefined;
    let closing = false;
    const held: string[] = [];
    const pendingImport = hold("module load", () => vi.waitFor(() => {
      assert.ok(existsSync(join(barrier, "pending")));
    }, { timeout: 5_000 }));
    const pendingCheckpoint = hold("checkpoint waiting for reader", () => vi.waitFor(() => {
      assert.equal(Atomics.load(gate, checkpointGate), 1);
    }, { timeout: 5_000 }));
    const checkpointReply = hold("checkpoint finished during module load", () => vi.waitFor(() => {
      assert.ok(checkpoint);
      return checkpoint;
    }, { timeout: 5_000 }));
    const blockedImport = hold("module evaluation blocked", () => vi.waitFor(() => {
      assert.ok(existsSync(join(barrier, "blocked")));
    }, { timeout: 5_000 }));
    return {
      async open() {
        mkdirSync(barrier);
        worker = new Worker(LANE_LAZY_ENTRY, { workerData: {
          start: prepareReadLaneStart(fixture.profile.admission, fixture.database, "navigation"),
          activity, gate, clock: "host",
        }, execArgv: workerExecArgv(), env: workerBootstrapEnvironment() });
        worker.once("exit", () => exited.resolve());
        worker.on("message", (input: unknown) => {
          const { kind } = z.object({ kind: z.string() }).parse(input);
          if (kind === "ready") ready = true;
          if (kind === "checkpoint" || kind === "checkpoint-failed") checkpoint = kind;
        });
        await vi.waitFor(() => assert.ok(ready), { timeout: 15_000 });
        await pendingImport();
        if (closing) return;
        Atomics.store(gate, reader, 1);
        worker.postMessage({ kind: "checkpoint", id: 1 });
        await pendingCheckpoint();
        if (closing) return;
        Atomics.store(gate, reader, 0);
        Atomics.notify(gate, reader);
        assert.equal(await checkpointReply(), "checkpoint");
        if (closing) return;
        writeFileSync(join(barrier, "release"), "");
        await blockedImport();
      },
      async close() {
        closing = true;
        assert.ok(worker);
        const reported = readLaneActivity(activity);
        if (!/^loading dashboard-lane-lazy-read\.(?:ts|js)$/u.test(reported)) {
          held.push(`pending module load reported as ${reported}`);
        }
        await closeReadLane({ name: "navigation", worker, ready: true, exited: exited.promise, activity }, error => {
          held.push(error.message);
        });
      },
      stillHeld: () => held,
      async dispose() {
        await worker?.terminate();
        rmSync(barrier, { recursive: true, force: true });
        await fixture.close();
      },
    };
  });
}, 60_000);

it.each([
  { phase: "targets", stopAt: 2 },
  { phase: "rows", stopAt: 7 },
  { phase: "assembly", stopAt: 403 },
])("closes during notification-list $phase without publishing a partial frame", ({ phase, stopAt }) => closeDuringRender(phase, stopAt));

it.each([
  { phase: "snooze expiry", stopAt: 199 },
  { phase: "row preparation", stopAt: 200 },
])("interrupts $phase before another synchronous pass while the close message is pending", ({ phase, stopAt }) => closeDuringRender(phase, stopAt));

async function closeDuringRender(phase: string, stopAt: number) {
  const fixture = await openBoundDatabaseFixture("model-close");
  cleanups.push(() => fixture.close());
  const synchronous = phase === "snooze expiry" || phase === "row preparation";
  const large = phase === "assembly" || synchronous;
  if (large) fixture.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  const lastSeenAt = systemClock.now().toISOString();
  fixture.database.withAuthorityTransaction(repositories => {
    for (let seed = 1; seed <= (large ? 202 : 3); seed++) {
      if (large) repositories.runs.enqueue(runRecordOf({ seed }));
      if (seed <= 198) repositories.notifications.create({
        ...notificationRecordOf({ seed, title: "Synthetic notice", lastSeenAt }), dedupeFingerprint: String(seed).padStart(64, "0"),
      });
    }
  });
  const { port1, port2 } = new MessageChannel();
  cleanups.push(() => port1.close(), () => port2.close());
  const activity = createLaneActivity();
  const lanes = ReadLaneNameSchema.options;
  const gate = new Int32Array(new SharedArrayBuffer((1 + lanes.length) * Int32Array.BYTES_PER_ELEMENT));
  const exited = new Promise<void>(resolve => port1.once("close", resolve));
  const worker = { postMessage: (message: unknown) => port1.postMessage(message), terminate: async () => { throw new Error("unexpected forced close"); } };
  const frames: unknown[] = [];
  const forced: Error[] = [];
  let interrupted = "";
  let readsAfterClose = 0;
  let turned = false;
  let delivered = false;
  let pending = false;
  let checks = 0;
  let started = 0;
  let closing: Promise<void> | undefined;
  port1.on("message", (reply: { kind: string }) => {
    if (reply.kind !== "model") return;
    frames.push(reply);
    if (frames.length === 1) port1.postMessage({ kind: "model-open", key: "notification-list", request: 1 });
    else if (!closing) port1.postMessage({ kind: "close" });
  });
  await runModelLane(port2, { start: prepareReadLaneStart(fixture.profile.admission, fixture.database, "model"), activity, gate, clock: "system" }, {
    ...notificationView,
    render(entities, native, history, read) {
      if (read.key !== "notification-list") return notificationView.render(entities, native, history, read);
      if (synchronous) {
        const notices = [...entities.globals.notices];
        const first = notices[0];
        Object.defineProperty(notices, 0, { get() {
          if (closing) readsAfterClose++;
          return first;
        } });
        entities.globals = { ...entities.globals, notices };
      }
      return notificationView.render(entities, native, history, {
        ...read,
        phase(name) {
          read.phase(name);
          if (checks !== stopAt - 1 || closing) return;
          interrupted = readLaneActivity(activity);
          if (synchronous) {
            port2.once("message", () => { delivered = true; });
            setImmediate(() => { turned = true; });
          }
          started = performance.now();
          closing = closeReadLane({ name: "model", worker, ready: true, exited, activity }, error => { forced.push(error); });
        },
        checkClosing() {
          if (closing && synchronous) {
            pending = !turned && !delivered;
          }
          checks++;
          read.checkClosing();
        },
      });
    },
  });
  await exited;
  assert.equal(frames.length, 1, interrupted);
  if (large) assert.match(interrupted, /198 notices, 202 runs/u);
  assert.ok(closing);
  await closing;
  assert.ok(performance.now() - started < 2_000);
  assert.deepEqual(forced, []);
  if (synchronous) {
    assert.ok(pending);
    assert.ok(delivered);
    process.stderr.write(`Model lane close queued behind synchronous notification render at ${interrupted}, no event loop turn, first notice reads after close ${readsAfterClose}\n`);
    assert.equal(readsAfterClose, 0);
  }
  assert.equal(checks, stopAt);
  assert.match(interrupted, new RegExp(`notification-list ${phase} [0-9]+ ms ${stopAt - 1} checks`, "u"));
  assert.equal(Atomics.load(gate, 1 + lanes.indexOf("model")), 0);
  assert.equal(readLaneActivity(activity), "closed");
}

function closingDuringRunEvidence(database: AuthorityDatabase, onCheckPassed: () => void, onReturn: () => void): AuthorityDatabase {
  const { changes } = database;
  const tracked: AuthorityDatabase["changes"] = { ...changes, trackAuthorityRuns: tables => {
    const track = changes.trackAuthorityRuns(tables);
    return (interrupt: Parameters<typeof track>[0]) => {
      const revision = track(interrupt && (() => {
        interrupt();
        onCheckPassed();
      }));
      onReturn();
      return revision;
    };
  } };
  return new Proxy(database, { get(target, property) {
    if (property === "changes") return tracked;
    const value: unknown = Reflect.get(target, property, target);
    if (typeof value !== "function") return value;
    return (...input: unknown[]): unknown => Reflect.apply(value, target, input);
  } });
}

it("closes at a later admission check when the close arrives after the run-evidence read has started on a change backlog", async () => {
  const fixture = await openBoundDatabaseFixture("model-close-run-evidence");
  cleanups.push(() => fixture.close());
  fixture.database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  const lastSeenAt = systemClock.now().toISOString();
  fixture.database.withAuthorityTransaction(repositories => {
    for (let seed = 1; seed <= 200; seed++) {
      repositories.runs.enqueue(runRecordOf({ seed }));
      if (seed <= 198) repositories.notifications.create({
        ...notificationRecordOf({ seed, title: "Synthetic notice", lastSeenAt }), dedupeFingerprint: String(seed).padStart(64, "0"),
      });
    }
  });
  const { port1, port2 } = new MessageChannel();
  cleanups.push(() => port1.close(), () => port2.close());
  const activity = createLaneActivity();
  const lanes = ReadLaneNameSchema.options;
  const gate = new Int32Array(new SharedArrayBuffer((1 + lanes.length) * Int32Array.BYTES_PER_ELEMENT));
  const exited = new Promise<void>(resolve => port1.once("close", resolve));
  const worker = { postMessage: (message: unknown) => port1.postMessage(message), terminate: async () => { throw new Error("unexpected forced close"); } };
  const frames: unknown[] = [];
  const forced: Error[] = [];
  const phasesAfterClose: string[] = [];
  let interrupted = "";
  let evidenceReturned = false;
  let checksAfterClose = 0;
  let started = 0;
  let closing: Promise<void> | undefined;
  port1.on("message", (reply: { kind: string }) => {
    if (reply.kind !== "model") return;
    frames.push(reply);
    if (frames.length !== 1) return;
    fixture.database.withAuthorityTransaction(repositories => {
      for (const seed of [201, 202]) repositories.runs.enqueue(runRecordOf({ seed }));
    });
    port1.postMessage({ kind: "model-open", key: "notification-list", request: 1 });
  });
  await runModelLane(port2, { start: prepareReadLaneStart(fixture.profile.admission, fixture.database, "model"), activity, gate, clock: "system" }, {
    ...notificationView,
    render(entities, native, history, read) {
      if (read.key !== "notification-list") return notificationView.render(entities, native, history, read);
      const requestClose = () => {
        if (closing) return;
        interrupted = readLaneActivity(activity);
        started = performance.now();
        closing = closeReadLane({ name: "model", worker, ready: true, exited, activity }, error => { forced.push(error); });
      };
      const watched = closingDuringRunEvidence(history, requestClose, () => {
        evidenceReturned = true;
        requestClose();
      });
      return notificationView.render(entities, native === history ? watched : native, watched, {
        ...read,
        phase(name) {
          if (closing) phasesAfterClose.push(name);
          read.phase(name);
        },
        checkClosing() {
          if (closing) checksAfterClose++;
          read.checkClosing();
        },
      });
    },
  });
  await exited;
  assert.equal(frames.length, 1, interrupted);
  assert.ok(closing);
  await closing;
  assert.ok(performance.now() - started < 2_000);
  assert.deepEqual(forced, []);
  assert.match(interrupted, /^read model notification-list row preparation [0-9]+ ms [0-9]+ checks \(198 notices, 202 runs\)$/u);
  assert.equal(evidenceReturned, false, "the run-evidence read finished admitting the backlog after the close was requested");
  assert.deepEqual(phasesAfterClose, []);
  assert.equal(checksAfterClose, 1);
  assert.equal(Atomics.load(gate, 1 + lanes.indexOf("model")), 0);
  assert.equal(readLaneActivity(activity), "closed");
}, 60_000);
