import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { realWorkerProcessSpawner } from "../../../../../src/backend/app/composition/dashboard/worker-process.js";
import { createNominatimGeocodeAdapter } from "../../../../../src/backend/processing/providers/geocode-adapters.js";
import { requireStoppedPool } from "../../../../../src/backend/runtime/workers/worker-pool.js";
import { WorkerExitLogUnreconciledError } from "../../../../../src/backend/runtime/workers/worker-pool-settlement.js";
import { createBrowserRoots, workerProfileDirectory, type BrowserRootLaunchInput } from "../../../../../src/backend/storage/browser-roots.js";
import { systemClock } from "../../../../../src/rules/time/clock.js";
import { createDashboardChildTestWorld, type RealChildRecord } from "../../../../support/helpers/backend/dashboard-child-world.js";
import { createDashboardPoolTestWorld } from "../../../../support/helpers/backend/dashboard-pool-world.js";
import { releaseAdmissionFixture, releaseAdmissionFixtures } from "../../../../support/helpers/admission-fixture.js";

const children = createDashboardChildTestWorld(() => { releaseAdmissionFixtures(); }, root => { releaseAdmissionFixture(root); });
const pools = createDashboardPoolTestWorld(children);
afterEach(pools.cleanup, 30_000);

async function realHarness(mode: "obey" | "ignore-stop", logWriter?: Parameters<typeof realWorkerProcessSpawner>[2], sendFailure = (): Error | null => null) {
  const records: RealChildRecord[] = [];
  const h = await pools.openControlHarness({}, lifetime => {
    const record = children.realStubSpawner(records, lifetime);
    const spawn = logWriter === undefined ? undefined : realWorkerProcessSpawner(lifetime, createNominatimGeocodeAdapter({ clock: systemClock }), logWriter);
    return { launch: children.stubLaunch(lifetime, mode), spawn: request => {
      const port = record(request, spawn);
      return { ...port, send: (message, callback) => { const failure = sendFailure(); if (failure === null) port.send(message, callback); else callback(failure); } };
    } };
  });
  const output = () => JSON.stringify({ records: records.map(record => record.argv.join(" ")), members: h.workers.pool.snapshot(), faults: h.faults.map(fault => fault.message) });
  return { h, records, output };
}

async function fireDeadlines(h: Awaited<ReturnType<typeof realHarness>>["h"], ms: number) {
  h.clock.advanceMonotonic(ms);
  for (const entry of h.scheduler.pending()) if (!entry.cancelled() && entry.deadlineMonotonicMs <= h.clock.monotonicMs()) entry.fire();
  await new Promise(resolve => setTimeout(resolve, 0));
}

async function claimWithPendingCancel(h: Awaited<ReturnType<typeof realHarness>>["h"], output: () => string) {
  await pools.planWorkers(h, 1);
  await children.waitFor(() => pools.view(h).state === "running", "a running member", output);
  assert.equal((await pools.launchCommands(h).submit(pools.dashboardLaunch(h).request)).state, "applied");
  const claimed = h.database.authority.runs.claimNext({ workflow: pools.WORKFLOW, workerId: pools.WORKER_1, now: h.clock.now().toISOString() });
  assert.equal(claimed.state, "claimed"); assert.ok(claimed.state === "claimed");
  const runId = claimed.run.envelope.runId;
  assert.equal(h.kernel.execute({ ...pools.envelope(h), family: "run", type: "cancel",
    target: { runId, expectedVersion: claimed.run.version } }).state, "applied");
  assert.equal(h.database.authority.runs.get(runId)?.cancelRequested, true);
  return runId;
}

describe("real worker processes under the composed pool", () => {
  it.each(["settled", "failed"] as const)("observes OS exit before a %s log reconciliation", async outcome => {
    const barrier = Promise.withResolvers<void>();
    let reconciling = false;
    const failure = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    const logFaults: unknown[] = [];
    const unexpected = (): never => { throw new Error("unexpected log writer call"); };
    const logWriter = {
      publish: unexpected, flush: unexpected, reportFault: (error: unknown) => { logFaults.push(error); },
      reconcile: () => { reconciling = true; return barrier.promise; },
    };
    const { h, records, output } = await realHarness("obey", logWriter);
    const runId = await claimWithPendingCancel(h, output);

    const first = records[0]; assert.ok(first?.pid !== undefined);
    let finished = false;
    const shutdown = h.workers.pool.stopAll("shutdown").then(views => { finished = true; return views; });
    try {
      await children.waitFor(() => reconciling, "log reconciliation to begin", output);
      assert.equal(children.pidAlive(first.pid), false);
      assert.equal(pools.view(h).state, "exited");
      assert.equal(h.changes.at(-1)?.state, "exited");
      assert.deepEqual(h.settled, []);
      assert.equal(finished, false);
    } finally {
      if (outcome === "failed" && reconciling) barrier.reject(failure);
      else barrier.resolve();
    }
    const views = await shutdown;
    assert.deepEqual(h.database.authority.runs.get(runId)?.lifecycle,
      { state: "terminal", outcome: "cancelled", endedAt: h.clock.now().toISOString() });
    if (outcome === "failed") {
      assert.deepEqual(logFaults, [failure]);
      assert.deepEqual(h.faults.map(fault => [fault instanceof WorkerExitLogUnreconciledError, fault.cause]), [[true, failure]]);
      assert.deepEqual(h.settled, [pools.WORKER_1]);
      assert.throws(() => { requireStoppedPool(views); }, { code: "WORKER_EXIT_SETTLEMENT_FAILED" });
      return;
    }
    requireStoppedPool(views);
    assert.equal(views[0]?.exit?.outcome, "stopped");
    assert.deepEqual(h.settled, [pools.WORKER_1]);
  }, 60_000);

  it("reaps a real child and settles its pending cancel after supervisor IPC fails with EPIPE", async () => {
    let sendFailure: Error | null = null;
    const { h, records, output } = await realHarness("obey", undefined, () => sendFailure);
    const runId = await claimWithPendingCancel(h, output);
    const first = records[0]; assert.ok(first?.pid !== undefined);
    sendFailure = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    h.workers.pool.wakeForWork(pools.WORKFLOW);
    await children.waitFor(() => pools.view(h).state === "stopping", "the fault escalation", output);
    await fireDeadlines(h, 120_000);
    await children.waitFor(() => h.settled.includes(pools.WORKER_1), "the child's exit settlement", output);
    assert.equal(children.pidAlive(first.pid), false);
    assert.equal(pools.view(h).exit?.outcome, "crashed");
    assert.deepEqual(h.database.authority.runs.get(runId)?.lifecycle,
      { state: "terminal", outcome: "cancelled", endedAt: h.clock.now().toISOString() });
  }, 60_000);

  it("runs two real children concurrently and settles a kill -9 as a crash while the peer keeps running", async () => {
    const { h, records, output } = await realHarness("obey");
    await pools.planWorkers(h, 2);
    await children.waitFor(() => h.workers.pool.snapshot().filter(view => view.state === "running").length === 2, "two running members", output);
    const [first, second] = records;
    assert.ok(first?.pid !== undefined && second?.pid !== undefined);
    assert.equal(children.pidAlive(first.pid) && children.pidAlive(second.pid), true);

    first.child.kill("SIGKILL");
    await children.waitFor(() => h.settled.length === 1, "the killed child's exit settlement", output);
    const views = h.workers.pool.snapshot();
    assert.equal(views.find(view => view.pid === first.pid)?.exit?.outcome, "crashed");
    assert.equal(views.find(view => view.pid === second.pid)?.state, "running");

    assert.equal((await h.kernel.executeWorkerPool({ ...pools.envelope(h), type: "retry-worker", target: pools.memberTarget(h) })).state, "applied");
    await children.waitFor(() => h.workers.pool.snapshot().filter(view => view.state === "running").length === 2, "the replacement member", output);
    assert.equal(records.length, 3, "the crashed member is replaced by a fresh process");
  }, 60_000);

  it("probes a killed child's open browser root closed while a live peer and its open root stay untouched, so the replacement can launch it", async () => {
    const { h, records, output } = await realHarness("obey");
    await pools.planWorkers(h, 2);
    await children.waitFor(() => h.workers.pool.snapshot().filter(view => view.state === "running").length === 2, "two running members", output);
    const [first, peer] = records;
    assert.ok(first?.pid !== undefined && peer?.pid !== undefined);
    const peerView = h.workers.pool.snapshot().find(view => view.pid === peer.pid);
    assert.ok(peerView !== undefined);
    const roots = createBrowserRoots(h.admission);
    const rootOf = (workerId: string, slotOrdinal: number): BrowserRootLaunchInput => ({ profileId: h.admission.profileBinding.profileId, profileRoot: h.profileRoot,
      profileDirectory: workerProfileDirectory({ profileRoot: h.profileRoot, slotOrdinal, system: "ucpath" }), credentialFingerprint: null,
      owner: { kind: "worker", database: h.database, workerId } });
    const input = rootOf(pools.WORKER_1, 1), peerInput = rootOf(peerView.member.workerId, peerView.member.ordinal);
    const crashed = roots.beginLaunch(input), peerLaunch = roots.beginLaunch(peerInput);
    for (const directory of [input.profileDirectory, peerInput.profileDirectory]) mkdirSync(directory, { recursive: true, mode: 0o700 });
    crashed.opened(); peerLaunch.opened();
    const peerRow = () => roots.inventory().roots.find(row => row.launch.launchId === peerLaunch.launchId);
    const peerBefore = peerRow();
    assert.equal(peerBefore?.launch.state, "open");

    first.child.kill("SIGKILL");
    await children.waitFor(() => h.settled.length === 1, "the killed child's exit settlement", output);
    assert.equal(h.faults.length, 0, output());
    const crashedRow = roots.inventory().roots.find(row => row.launch.launchId === crashed.launchId);
    assert.deepEqual([crashedRow?.launch.state, crashedRow?.native], ["closed", undefined]);
    assert.deepEqual(peerRow(), peerBefore, "the live peer's root is unchanged");
    assert.equal(h.workers.pool.snapshot().find(view => view.pid === peer.pid)?.state, "running");
    assert.equal(children.pidAlive(peer.pid), true);

    assert.equal((await h.kernel.executeWorkerPool({ ...pools.envelope(h), type: "retry-worker", target: pools.memberTarget(h) })).state, "applied");
    await children.waitFor(() => h.workers.pool.snapshot().filter(view => view.state === "running" && view.pid !== first.pid).length === 2, "the replacement member", output);
    const replacement = roots.beginLaunch(input);
    assert.notEqual(replacement.launchId, crashed.launchId);
    replacement.closing(); replacement.closed();
    peerLaunch.closing(); peerLaunch.closed();
  }, 90_000);

  it("stops a real child over IPC with exit code 0 and no signal", async () => {
    const { h, records, output } = await realHarness("obey");
    await pools.planWorkers(h, 1);
    await children.waitFor(() => pools.view(h).state === "running", "a running member", output);
    const record = records[0];
    assert.ok(record);
    const closed = once(record.child, "close");
    const stopped = h.workers.pool.stopAll("shutdown");
    const views = await stopped;
    assert.deepEqual(await closed, [0, null]);
    assert.ok(h.database.authority.workerPools.get(pools.WORKFLOW));
    await pools.cleanup();
    await children.cleanup();
    assert.deepEqual(views.map(view => [view.state, view.exit?.code, view.exit?.signal, view.exit?.outcome]), [["exited", 0, null, "stopped"]]);
    assert.equal(children.pidAlive(records[0]?.pid ?? 0), false);
  }, 60_000);

  it("holds both fixture stacks behind worker close when pool shutdown throws before stop", async () => {
    const order: string[] = [];
    children.cleanups.push(() => { order.push("fixture"); });
    const { h, records, output } = await realHarness("obey");
    await pools.planWorkers(h, 1);
    await children.waitFor(() => pools.view(h).state === "running", "a running member", output);
    const record = records[0];
    assert.ok(record);
    record.child.once("close", () => {
      order.push(h.database.authority.workerPools.get(pools.WORKFLOW) ? "closed" : "missing");
    });
    const fault = new AggregateError([new Error("stop refused")], "Child failed");
    children.cleanups.splice(-1, 1, () => { throw fault; });
    await assert.rejects(pools.cleanup(), (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors.length, 1);
      assert.equal(error.errors[0], fault);
      return true;
    });
    assert.deepEqual(order, ["closed", "fixture"]);
    assert.equal(record.child.signalCode, "SIGKILL");
  });

  it("keeps an unconfirmed worker's fixtures while a later cleanup batch still stops its own worker", async () => {
    const directory = mkdtempSync(join(tmpdir(), "relay-held-close-"));
    const holder = join(directory, "holder");
    const order: string[] = [];
    children.cleanups.push(() => { order.push("fixture"); });
    const records: RealChildRecord[] = [];
    let spawnWorker: ReturnType<typeof children.realStubSpawner> | undefined;
    await pools.openControlHarness({}, lifetime => {
      const record = children.realStubSpawner(records, lifetime);
      spawnWorker = record;
      return { launch: children.stubLaunch(lifetime), spawn: request => record(request) };
    });
    const spawn = children.required(spawnWorker, "the real worker spawner");
    const held = () => Number(readFileSync(holder, "utf8"));
    try {
      spawn({ command: "sh", args: ["-c", 'sleep 60 & echo $! > "$1"; exec sleep 60', "held", holder], cwd: process.cwd(), environment: process.env });
      await children.waitFor(() => existsSync(holder) && held() > 0, "the descendant holding the IPC channel", () => holder);
      await assert.rejects(children.cleanup(), { message: "Worker closure unconfirmed" });
      assert.deepEqual(order, []);
      spawn({ command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], cwd: process.cwd(), environment: process.env });
      const second = children.required(records[1], "the second batch worker");
      await assert.rejects(children.cleanup(), { message: "Worker closure unconfirmed" });
      assert.equal(second.child.signalCode, "SIGKILL");
      assert.equal(children.pidAlive(children.required(second.pid, "the second worker pid")), false);
      assert.deepEqual(order, []);
      process.kill(held(), "SIGKILL");
      await children.cleanup();
      assert.deepEqual(order, ["fixture"]);
    } finally {
      const descendant = existsSync(holder) ? held() : 0;
      if (descendant > 1 && children.pidAlive(descendant)) process.kill(descendant, "SIGKILL");
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);

  it("escalates a real child that ignores Stop and SIGTERM to SIGKILL and still finishes shutdown", async () => {
    const { h, records, output } = await realHarness("ignore-stop");
    await pools.planWorkers(h, 1);
    await children.waitFor(() => pools.view(h).state === "running", "a running member", output);
    const stopping = h.workers.pool.stopAll("shutdown");
    await fireDeadlines(h, 120_000);
    await children.waitFor(() => records[0]?.child.signalCode === null && pools.view(h).state === "stopping", "SIGTERM to be ignored", output, 2_000);
    await fireDeadlines(h, 30_000);
    const views = await stopping;
    assert.deepEqual(views.map(view => [view.state, view.exit?.signal, view.held]), [["exited", "SIGKILL", undefined]]);
  }, 60_000);
});
