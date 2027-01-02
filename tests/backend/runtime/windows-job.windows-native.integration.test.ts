import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { once } from "node:events";
import * as jobsApi from "../../../src/backend/runtime/windows-job.js";
import { reconcileExitEffects, settleWorkerExit } from "../../../src/backend/runtime/workers/worker-pool-settlement.js";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { isNativeKoffi } from "../../../src/backend/app/host/native-koffi.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import { spawnBrowserLauncher } from "../../../src/backend/runtime/browser/windows-browser.js";
import { ownWorkerChild } from "../../support/helpers/owned-child.js";
import { createWorkerPool } from "../../../src/backend/runtime/workers/worker-pool.js";
import { createTimeoutDeadlineScheduler } from "../../../src/backend/runtime/scheduling/timeout-deadline-scheduler.js";
import { member } from "../../support/helpers/backend/worker-pool-world.js";
import { containFixture, ownJobs, profileId, startJobFixture, workerReply } from "../../support/helpers/windows-job-request.js";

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

it("retains launch and close errors while retrying an unassigned job once", () => {
  const launch = new Error("launch failed");
  const first = new Error("first close");
  const second = new Error("second close");
  const close = vi.fn(() => { throw second; }).mockImplementationOnce(() => { throw first; });
  const job = { activeProcesses: () => 0, assign() { assert.fail(); }, closed: () => false, close };
  assert.throws(() => jobsApi.spawnInWindowsJob(job, () => { throw launch; }, "worker"), error => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [launch, first, second]);
    return true;
  });
  assert.equal(close.mock.calls.length, 2);
});

describe.skipIf(process.platform !== "win32")("Windows worker jobs", () => {
  it("refuses launch before spawning if the job API is unavailable", async () => {
    const native: unknown = createRequire(import.meta.url)("koffi");
    assert.ok(isNativeKoffi(native));
    const failure = new Error("job API unavailable");
    const jobs = ownJobs();
    const load = vi.spyOn(native, "load").mockImplementationOnce(() => { throw failure; });
    try {
      assert.throws(() => jobs.start(tmpdir(), "idle"), failure);
    } finally {
      load.mockRestore();
      await jobs.stop();
    }
  });

  it.each(["disconnect", "launcher"])("ends the browser tree after launcher-only loss during %s", async mode => {
    const root = mkdtempSync(join(tmpdir(), "relay launcher "));
    const jobs = ownJobs();
    try {
      const backend = await startJobFixture(root, mode, jobs);
      let output = "";
      backend.child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        output = (output + chunk).slice(-2048);
      });
      jobs.add(async () => {
        try {
          await backend.stop();
        } catch (cause) {
          const { pid, exitCode, signalCode } = backend.child;
          throw new Error(`Backend ${pid} during ${mode} exited with ${signalCode ?? exitCode}, last stderr: ${output || "(empty)"}`, { cause });
        }
      });
      const launcher = Number(readFileSync(join(root, "launcher"), "utf8"));
      assert.ok(Number.isSafeInteger(launcher) && launcher > 0 && alive(launcher));
      const pids = descendants(root);
      const reply = workerReply(backend.child);
      backend.child.send("end-launcher");
      assert.equal(await reply, "ready");
      await gone([launcher, ...pids]);
      assert.ok(backend.child.pid && alive(backend.child.pid));
    } finally {
      await jobs.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("closes the gate and retries failed admission cleanup when the launcher exits", async () => {
    const jobs = ownJobs();
    const job = jobsApi.createWindowsJob();
    try {
      const child = spawnBrowserLauncher(process.execPath, ["-e", "process.exit(0)"]);
      jobs.add(ownWorkerChild(child));
      const exit = once(child, "exit", { signal: AbortSignal.timeout(8_000) });
      const assign = job.assign;
      job.assign = pid => {
        assign(pid);
        throw new Error("membership unproved");
      };
      vi.spyOn(child, "kill").mockReturnValueOnce(false);
      const fail = () => { throw new Error("close failed"); };
      vi.spyOn(job, "close").mockImplementationOnce(fail).mockImplementationOnce(fail);
      assert.throws(() => jobsApi.spawnInWindowsJob(job, () => child, "browser"), jobsApi.WindowsBrowserContainmentError);
      const gate = child.stdio.at(5);
      assert.ok(gate instanceof Writable && gate.destroyed);
      await exit;
      assert.ok(job.closed());
    } finally {
      job.close();
      await jobs.stop();
    }
  });

  it.each([0, 1, undefined])("checks the active count again on a force retry with %s processes", async count => {
    const jobs = ownJobs();
    const job = jobsApi.createWindowsJob();
    const factory = vi.spyOn(jobsApi, "createWindowsJob").mockReturnValueOnce(job);
    try {
      const worker = jobs.start(tmpdir(), "idle");
      assert.equal(await workerReply(worker.child), "ready");
      assert.equal(job.activeProcesses(), 1);
      const active = vi.spyOn(job, "activeProcesses").mockReturnValueOnce(1).mockReturnValueOnce(count);
      vi.spyOn(job, "close").mockImplementationOnce(() => { throw new Error("close failed"); });
      assert.equal(worker.kill(), false);
      assert.equal(worker.wasForced(), false);
      assert.equal(worker.kill(), true);
      assert.equal(active.mock.calls.length, 2);
      assert.equal(worker.wasForced(), count !== 0);
    } finally {
      factory.mockRestore();
      await jobs.stop();
      job.close();
    }
  });

  it.each(["cooperate", "ignore", "retry"])("drains before ending the tree when workers %s", async mode => {
    const root = mkdtempSync(join(tmpdir(), "relay job "));
    const jobs = ownJobs();
    try {
      const unrelated = await startJobFixture();
      jobs.add(unrelated.stop);
      const job = jobsApi.createWindowsJob();
      const factory = vi.spyOn(jobsApi, "createWindowsJob").mockReturnValueOnce(job);
      const worker = (() => {
        try {
          return jobs.start(root, mode);
        } finally {
          factory.mockRestore();
        }
      })();
      const failure = new Error("first close failed");
      const faults: unknown[] = [];
      if (mode === "retry") vi.spyOn(job, "close").mockImplementationOnce(() => { throw failure; });
      const { child } = worker;
      containFixture(child.pid, jobs);
      child.send("begin");
      const sibling = jobs.start(root, "idle");
      const forces: string[] = [];
      const pool = createWorkerPool({
        clock: systemClock, scheduler: createTimeoutDeadlineScheduler(systemClock), platform: process.platform,
        ids: { uuid: randomUUID }, profileId, sessionGeneration: 3, settleExit: () => undefined,
        timeouts: { readyMs: 8_000, gracefulMs: 2_000, settlementMs: 2_000 },
        onFault: (_member, error) => { faults.push(error); },
        spawn: () => ({
          pid: child.pid,
          wasForced: worker.wasForced,
          killFailure: worker.killFailure,
          send(message, callback) { child.send(message, callback); },
          kill(signal) {
            forces.push(readFileSync(join(root, "receipt"), "utf8"));
            assert.equal(signal, undefined);
            return worker.kill();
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
      assert.equal(exit.forced, mode === "cooperate" ? undefined : true);
      assert.deepEqual(faults, mode === "retry" ? [failure] : []);
      assert.equal(readFileSync(join(root, "receipt"), "utf8"), mode === "cooperate" ? "closed" : "attempting");
      assert.deepEqual(forces, mode === "cooperate" ? [] : mode === "retry" ? ["attempting", "attempting"] : ["attempting"]);
      await gone(pids);
      assert.equal(worker.kill(), false);
      for (const other of [unrelated.child, sibling.child]) {
        assert.ok(other.pid && alive(other.pid));
      }
    } finally {
      await jobs.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ends a crashed worker's child while a separate worker still replies", async () => {
    const root = mkdtempSync(join(tmpdir(), "relay worker loss "));
    const jobs = ownJobs();
    try {
      const sibling = jobs.start(root, "idle").child;
      assert.equal(await workerReply(sibling), "ready");
      const worker = jobs.start(root, "loss");
      const { child } = worker;
      const memberIds = containFixture(child.pid, jobs);
      child.send("begin");
      assert.equal(await workerReply(child), "ready");
      const [owner, descendant] = readFileSync(join(root, "tree"), "utf8").split(",").map(Number);
      assert.equal(owner, child.pid);
      assert.notEqual(descendant, owner);
      const members = memberIds();
      assert.ok(members.includes(owner));
      assert.ok(members.includes(descendant));
      const exit = once(child, "exit");
      assert.ok(child.kill("SIGKILL"));
      await exit;
      assert.ok(worker.closed());
      assert.equal(worker.wasForced(), false);
      await expect.poll(memberIds).toEqual([]);
      const reply = workerReply(sibling);
      sibling.send("ping");
      assert.equal(await reply, "ready");
    } finally {
      await jobs.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a failed cleanup close retryable without losing exit", async () => {
    const jobs = ownJobs();
    const job = jobsApi.createWindowsJob();
    const factory = vi.spyOn(jobsApi, "createWindowsJob").mockReturnValueOnce(job);
    try {
      const worker = jobs.start(tmpdir(), "idle");
      assert.equal(await workerReply(worker.child), "ready");
      const close = vi.spyOn(job, "close").mockImplementationOnce(() => { throw new Error("close failed"); });
      const exit = once(worker.child, "exit", { signal: AbortSignal.timeout(2_000) });
      assert.ok(worker.child.kill("SIGKILL"));
      await exit;
      assert.equal(worker.wasForced(), false);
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
      assert.equal(worker.kill(), true);
      await exit;
    } finally {
      await jobs.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["backend", "before-ready", "before-byte", "shared", "ignore-closed-pipe"])("ends the whole tree on hard backend loss during %s", async mode => {
    const root = mkdtempSync(join(tmpdir(), "relay crash "));
    const jobs = ownJobs();
    try {
      writeFileSync(join(root, "stall.cjs"), "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);");
      const backend = await startJobFixture(root, mode, jobs);
      jobs.add(backend.stop);
      const pids = mode === "before-ready" || mode === "before-byte"
        ? [Number(readFileSync(join(root, "stalled"), "utf8"))] : descendants(root);
      if (mode === "backend") assert.equal(pids.length, 3);
      assert.ok(pids.every(alive));
      await backend.stop();
      await gone(pids);
      if (mode === "before-byte") assert.equal(existsSync(join(root, "started")), false);
    } finally {
      await jobs.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
