import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import { flush, member, running, world } from "../../../support/helpers/backend/worker-pool-world.js";

describe("idle worker retirement", () => {
  it("reuses a worker inside the idle window and settles its exit five minutes after the last run", async () => {
    const w = world();
    assert.deepEqual(w.pool.snapshot(), []);
    const { port, view } = await running(w);
    const runId = "00000000-0000-4000-8000-000000000001";
    port.message({ kind: "worker-activity", activity: { state: "busy", runId } });
    port.message({ kind: "worker-activity", activity: { state: "idle" } });
    await w.advance(299_999);
    w.pool.wakeForWork(member.workflowId);
    await flush();
    await w.advance(1);
    assert.deepEqual(port.sent, [{ kind: "worker-work-available" }]);
    assert.equal(w.pool.snapshot()[0]?.lifetimeId, view.lifetimeId);
    port.message({ kind: "worker-activity", activity: { state: "busy", runId } });
    await w.advance(360_000);
    port.message({ kind: "worker-activity", activity: { state: "idle" } });
    await w.advance(299_999);
    assert.equal(w.pool.snapshot()[0]?.state, "running");
    await w.advance(1);
    assert.deepEqual(port.sent.at(-1), { kind: "worker-stop", reason: "idle", mode: "after-run" });
    assert.equal(w.pool.snapshot()[0]?.state, "stopping");
    assert.deepEqual(w.settled, []);
    port.exit();
    await w.advance(60_000);
    assert.equal(w.pool.snapshot()[0]?.exit?.settlement, "settled");
    assert.equal(w.settled.length, 1);
  });

  it("keeps a single warm worker per workflow one minute after a burst", async () => {
    const w = world();
    const { port: first } = await running(w);
    const { port: second } = await running(w, { ...member, workerId: "person-lookup-worker-2", ordinal: 2, poolIndex: 2 });
    const { port: otherWorkflow } = await running(w, { ...member, workflowId: "onboarding", workerId: "onboarding-worker-1", ordinal: 3 });
    for (const port of [first, second]) port.message({ kind: "worker-activity", activity: { state: "busy", runId: randomUUID() } });
    await w.advance(60_000);
    assert.deepEqual([first.sent.length, second.sent.length, otherWorkflow.sent.length], [0, 0, 0]);
    first.message({ kind: "worker-activity", activity: { state: "idle" } });
    await w.advance(1_000);
    second.message({ kind: "worker-activity", activity: { state: "idle" } });
    await w.advance(30_000);
    assert.deepEqual(first.sent, [{ kind: "worker-stop", reason: "idle", mode: "after-run" }]);
    first.exit();
    await w.advance(30_000);
    assert.deepEqual(w.pool.snapshot().filter(view => view.state !== "exited").map(view => view.member.workerId), ["person-lookup-worker-2", "onboarding-worker-1"]);
  });

  it("retains the last worker while runnable work awaits a claim", async () => {
    let queued = true;
    const pool = world({ hasQueuedWork: workflow => queued && workflow === member.workflowId });
    const { port } = await running(pool);
    await pool.advance(300_000);
    assert.equal(port.sent.length, 0);

    queued = false;
    await pool.advance(300_000);
    assert.deepEqual(port.sent, [{ kind: "worker-stop", reason: "idle", mode: "after-run" }]);
  });

  it("reports a failed demand read without stopping the worker", async () => {
    const failure = new Error("demand read failed");
    const pool = world({ hasQueuedWork: () => { throw failure; } });
    const { port } = await running(pool);
    await pool.advance(300_000);
    assert.deepEqual(pool.faults, [failure]);
    assert.equal(port.sent.length, 0);
  });
});
