import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import * as jobsApi from "../../../src/backend/runtime/windows-job.js";
import { reconcileExitEffects, settleWorkerExit } from "../../../src/backend/runtime/workers/worker-pool-settlement.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { isNativeKoffi } from "../../../src/backend/native-koffi.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import { spawnWorkerProcess } from "../../../src/backend/app/composition/dashboard/worker-spawner.js";
import { createWorkerPool } from "../../../src/backend/runtime/workers/worker-pool.js";
import { createTimeoutDeadlineScheduler } from "../../../src/backend/runtime/scheduling/timeout-deadline-scheduler.js";
import { member } from "../../support/helpers/backend/worker-pool-world.js";
import { jobRequest, ownJobs, profileId, startJobFixture, workerReply } from "../../support/helpers/windows-job-request.js";

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    assert.ok(error instanceof Error && "code" in error && error.code === "ESRCH");
    return false;
  }
}

function descendants(root: string) {
  const values = readFileSync(join(root, "tree"), "utf8").split(",").map(Number);
  assert.ok(values.length >= 2 && values.every(pid => Number.isSafeInteger(pid) && pid > 0));
  assert.ok(values.every(alive));
  return values;
}

async function gone(pids: number[]) {
  await expect.poll(() => pids.filter(alive), { timeout: 7_000 }).toEqual([]);
}

describe.skipIf(process.platform !== "win32")("Windows worker jobs", () => {
  it("refuses launch before spawning if the job API is unavailable", () => {
    const native: unknown = createRequire(import.meta.url)("koffi");
    assert.ok(isNativeKoffi(native));
    const failure = new Error("job API unavailable");
    const load = vi.spyOn(native, "load").mockImplementationOnce(() => { throw failure; });
    try {
      assert.throws(() => spawnWorkerProcess(jobRequest(tmpdir(), "idle")), failure);
    } finally {
      load.mockRestore();
    }
  });

  it.each(["cooperate", "ignore"])("drains before ending the tree when workers %s", async mode => {
    const root = mkdtempSync(join(tmpdir(), "relay job "));
    const jobs = ownJobs();
    try {
      const unrelated = await startJobFixture();
      jobs.add(unrelated.stop);
      const worker = jobs.start(root, mode);
      const { child } = worker;
      const sibling = jobs.start(root, "idle");
      const forces: string[] = [];
      const pool = createWorkerPool({
        clock: systemClock, scheduler: createTimeoutDeadlineScheduler(systemClock), platform: process.platform,
        ids: { uuid: randomUUID }, profileId, sessionGeneration: 3, settleExit: () => undefined,
        timeouts: { readyMs: 8_000, gracefulMs: 2_000, settlementMs: 2_000 },
        spawn: () => ({
          pid: child.pid,
          send(message, callback) { child.send(message, callback); },
          kill(signal) {
            forces.push(readFileSync(join(root, "receipt"), "utf8"));
            return worker.kill(signal);
          },
          reconcileExit: () => reconcileExitEffects(undefined, undefined, worker.reconcileExit),
          disconnect() { child.disconnect(); },
          onDisconnect(listener) { child.on("disconnect", listener); },
          onExit(listener) { child.once("exit", listener); },
          onError(listener) { child.on("error", listener); },
          onWorkerMessage(listener) { child.on("message", listener); },
        }),
      });
      const [view, ready] = await Promise.all([pool.start(member), workerReply(sibling.child)]);
      assert.equal(ready, "ready");
      const pids = descendants(root);
      Object.defineProperty(child, "pid", { value: unrelated.child.pid });
      const exit = await pool.stop({ workerId: member.workerId, lifetimeId: view.lifetimeId, expectedVersion: view.version }, "shutdown");
      assert.equal(exit.outcome, "stopped");
      assert.equal(readFileSync(join(root, "receipt"), "utf8"), mode === "cooperate" ? "closed" : "attempting");
      assert.deepEqual(forces, mode === "cooperate" ? [] : ["attempting"]);
      await gone(pids);
      assert.equal(worker.kill(undefined), false);
      for (const other of [unrelated.child, sibling.child]) {
        assert.ok(other.pid && alive(other.pid));
      }
    } finally {
      await jobs.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["force", "exit"])("keeps a failed %s close retryable without losing exit", async phase => {
    const jobs = ownJobs();
    const job = jobsApi.createWindowsJob();
    const factory = vi.spyOn(jobsApi, "createWindowsJob").mockReturnValueOnce(job);
    try {
      const worker = jobs.start(tmpdir(), "idle");
      assert.equal(await workerReply(worker.child), "ready");
      const close = vi.spyOn(job, "close").mockImplementationOnce(() => { throw new Error("close failed"); });
      const exit = once(worker.child, "exit", { signal: AbortSignal.timeout(2_000) });
      if (phase === "force") {
        assert.equal(worker.kill(undefined), false);
        assert.ok(worker.child.pid && alive(worker.child.pid));
        assert.equal(worker.kill(undefined), true);
        await exit;
        return;
      }
      assert.ok(worker.child.kill("SIGKILL"));
      await exit;
      const fact = { code: 1, signal: null, at: systemClock.now().toISOString(), outcome: "crashed" } as const;
      const settled = vi.fn();
      const port = { reconcileExit: () => reconcileExitEffects(undefined, undefined, worker.reconcileExit) };
      assert.equal((await settleWorkerExit(fact, port, settled)).state, "failed");
      assert.equal(settled.mock.calls.length, 0);
      assert.equal((await settleWorkerExit(fact, port, settled)).state, "settled");
      assert.equal(settled.mock.calls.length, 1);
      assert.equal(close.mock.calls.length, 2);
    } finally {
      factory.mockRestore();
      await jobs.stop();
      job.close();
    }
  });

  it("ends a worker blocked before the preload can run", async () => {
    const root = mkdtempSync(join(tmpdir(), "relay stall "));
    const jobs = ownJobs();
    try {
      writeFileSync(join(root, "stall.cjs"), 'process.send("blocked");\nAtomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);');
      const worker = jobs.start(root, "stalled");
      assert.equal(await workerReply(worker.child), "blocked");
      const exit = once(worker.child, "exit", { signal: AbortSignal.timeout(2_000) });
      assert.equal(worker.kill(undefined), true);
      await exit;
    } finally {
      await jobs.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["backend", "before-ready", "shared", "ignore-closed-pipe"])("ends the whole tree on hard backend loss during %s", async mode => {
    const root = mkdtempSync(join(tmpdir(), "relay crash "));
    const jobs = ownJobs();
    try {
      writeFileSync(join(root, "stall.cjs"), "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);");
      const backend = await startJobFixture(root, mode);
      jobs.add(backend.stop);
      const pids = mode === "before-ready" ? [Number(readFileSync(join(root, "stalled"), "utf8"))] : descendants(root);
      if (mode === "backend") assert.equal(pids.length, 3);
      assert.ok(pids.every(alive));
      await backend.stop();
      await gone(pids);
    } finally {
      await jobs.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
