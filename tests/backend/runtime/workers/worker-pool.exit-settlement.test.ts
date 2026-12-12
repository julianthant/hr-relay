import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { requireStoppedPool, type WorkerMemberView } from "../../../../src/backend/runtime/workers/worker-pool.js";
import { flush, member, running, world } from "../../../support/helpers/backend/worker-pool-world.js";

describe("worker pool", () => {
  it("reserves a workerId while a failed settlement is retried", async () => {
    let settle: (error?: Error) => void = () => {};
    let calls = 0;
    const w = world({ settle: () => {
      calls += 1;
      if (calls === 1) throw new Error("settlement refused");
      return new Promise<void>((resolve, reject) => { settle = error => error === undefined ? resolve() : reject(error); });
    } });
    const { port } = await running(w);
    port.exit(1, null); await flush();
    const first = w.pool.start(member);
    const second = w.pool.start(member);
    await assert.rejects(second, { code: "WORKER_ALREADY_RUNNING" });
    assert.equal(w.ports.length, 1);
    settle(new Error("still refused"));
    await assert.rejects(first, { code: "WORKER_EXIT_SETTLEMENT_FAILED" });
    assert.equal(w.ports.length, 1);
  });

  it("publishes death before settlement and ignores late IPC for the dead lifetime", async () => {
    const barrier = Promise.withResolvers<void>();
    const changes: WorkerMemberView[] = [];
    const w = world({ settle: () => barrier.promise, onChange: view => { changes.push(view); } });
    const { port } = await running(w);
    const at = w.clock.now().toISOString();
    port.exit(1, null);
    port.ready();
    port.exit(0, null);

    const observed = w.pool.snapshot()[0];
    assert.ok(observed);
    assert.equal(observed.state, "exited");
    assert.equal(changes.at(-1)?.state, "exited");
    assert.equal(observed.exit, undefined);
    assert.equal(w.faults.length, 0);
    assert.deepEqual(port.sent, []);
    assert.deepEqual(port.kills, []);
    assert.deepEqual(w.settled, [{ code: 1, signal: null, at, outcome: "crashed" }]);

    let stopped = false;
    const stop = w.pool.stop({ workerId: member.workerId, lifetimeId: observed.lifetimeId, expectedVersion: observed.version }, "operator")
      .then(exit => { stopped = true; return exit; });
    await flush();
    assert.equal(stopped, false);
    barrier.resolve();
    assert.equal((await stop).outcome, "crashed");
    requireStoppedPool(w.pool.snapshot());
  });

  for (const probe of ["start", "shutdown"] as const) for (const outcome of ["settled", "failed"] as const) {
    it(`holds ${probe} behind a pending first exit settlement (${outcome})`, async () => {
      let release: (error?: Error) => void = () => {};
      const barrier = new Promise<void>((resolve, reject) => { release = error => error === undefined ? resolve() : reject(error); });
      const w = world({ settle: () => barrier });
      const { port } = await running(w);
      port.exit(1, null); await flush();
      assert.equal(w.pool.snapshot()[0]?.state, "exited");
      assert.equal(w.pool.snapshot()[0]?.exit, undefined);
      assert.throws(() => { requireStoppedPool(w.pool.snapshot()); }, { code: "WORKER_EXIT_UNOBSERVED" });
      let done = false;
      const pending = (probe === "start" ? w.pool.start(member) : w.pool.stopAll("shutdown"))
        .then(value => { done = true; return value; }, (error: unknown) => { done = true; return error; });
      await flush(); await flush();
      assert.equal(w.ports.length, 1, "no replacement spawns during the first settlement");
      assert.equal(done, false, `${probe} waits for the first settlement`);
      release(outcome === "settled" ? undefined : new Error("settlement refused"));
      if (probe === "shutdown") {
        const views = await pending as readonly WorkerMemberView[];
        assert.equal(views[0]?.exit?.settlement, outcome);
        if (outcome === "settled") requireStoppedPool(views);
        else assert.throws(() => { requireStoppedPool(views); }, { code: "WORKER_EXIT_SETTLEMENT_FAILED" });
        assert.equal(w.ports.length, 1);
        return;
      }
      if (outcome === "failed") {
        assert.equal(((await pending) as { code?: string }).code, "WORKER_EXIT_SETTLEMENT_FAILED");
        assert.equal(w.ports.length, 1);
        return;
      }
      await flush();
      assert.equal(w.ports.length, 2);
      w.ports[1]?.ready();
      assert.equal(((await pending) as WorkerMemberView).state, "running");
    });
  }

  for (const probe of ["start", "shutdown"] as const) for (const outcome of ["settled", "failed"] as const) {
    it(`holds ${probe} behind the settlement of an exit observed after the observation window closed (${outcome})`, async () => {
      let release: (error?: Error) => void = () => {};
      const barrier = new Promise<void>((resolve, reject) => { release = error => error === undefined ? resolve() : reject(error); });
      const w = world({ settle: () => barrier });
      const { port, target } = await running(w);
      const stopped = assert.rejects(w.pool.stop(target, "operator"), { code: "WORKER_EXIT_UNOBSERVED" }); await flush();
      await w.advance(2_000); await w.advance(3_000); await w.advance(500);
      await stopped;
      assert.equal(w.pool.snapshot()[0]?.held, "exit-unobserved");
      port.exit(null, "SIGKILL"); await flush();
      assert.equal(w.pool.snapshot()[0]?.state, "exited");
      assert.equal(w.pool.snapshot()[0]?.exit, undefined);
      let done = false;
      const pending = (probe === "start" ? w.pool.start(member) : w.pool.stopAll("shutdown"))
        .then(value => { done = true; return value; }, (error: unknown) => { done = true; return error; });
      await flush(); await flush();
      assert.equal(done, false, `${probe} waits for the late exit's settlement`);
      assert.equal(w.ports.length, 1);
      release(outcome === "settled" ? undefined : new Error("settlement refused"));
      if (probe === "shutdown") {
        const views = await pending as readonly WorkerMemberView[];
        assert.equal(views[0]?.exit?.settlement, outcome);
        if (outcome === "settled") requireStoppedPool(views);
        else assert.throws(() => { requireStoppedPool(views); }, { code: "WORKER_EXIT_SETTLEMENT_FAILED" });
        return;
      }
      if (outcome === "failed") {
        assert.equal(((await pending) as { code?: string }).code, "WORKER_EXIT_SETTLEMENT_FAILED");
        assert.equal(w.ports.length, 1);
        return;
      }
      await flush();
      assert.equal(w.ports.length, 2);
      w.ports[1]?.ready();
      assert.equal(((await pending) as WorkerMemberView).state, "running");
    });
  }
});
