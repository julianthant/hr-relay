import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { isNativeKoffi } from "../../../src/backend/storage/windows-path-security.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import { spawnWorkerProcess } from "../../../src/backend/app/composition/dashboard/worker-spawner.js";
import { createWorkerPool } from "../../../src/backend/runtime/workers/worker-pool.js";
import { createTimeoutDeadlineScheduler } from "../../../src/backend/runtime/scheduling/timeout-deadline-scheduler.js";
import { member } from "../../support/helpers/backend/worker-pool-world.js";
import { jobRequest, profileId, startJobFixture } from "../../support/helpers/windows-job-request.js";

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
  await expect.poll(() => pids.filter(alive), { timeout: 10_000 }).toEqual([]);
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
    const worker = spawnWorkerProcess(jobRequest(root, mode));
    const { child } = worker;
    const sibling = spawnWorkerProcess(jobRequest(root, "idle"));
    const unrelated = await startJobFixture();
    const forces: string[] = [];
    try {
      const pool = createWorkerPool({
        clock: systemClock, scheduler: createTimeoutDeadlineScheduler(systemClock), platform: process.platform,
        ids: { uuid: randomUUID }, profileId, sessionGeneration: 3, settleExit: () => undefined,
        timeouts: { gracefulMs: 2_000 },
        spawn: () => ({
          pid: child.pid,
          send(message, callback) { child.send(message, callback); },
          kill(signal) {
            forces.push(readFileSync(join(root, "receipt"), "utf8"));
            return worker.kill(signal);
          },
          disconnect() { child.disconnect(); },
          onDisconnect(listener) { child.on("disconnect", listener); },
          onExit(listener) { child.once("exit", listener); },
          onError(listener) { child.on("error", listener); },
          onWorkerMessage(listener) { child.on("message", listener); },
        }),
      });
      const [view] = await Promise.all([pool.start(member), once(sibling.child, "message")]);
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
      worker.kill(undefined);
      sibling.kill(undefined);
      await unrelated.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ends the worker, its first child and sandboxed Edge when the backend dies", async () => {
    const root = mkdtempSync(join(tmpdir(), "relay crash "));
    const backend = await startJobFixture(root);
    try {
      const pids = descendants(root);
      assert.equal(pids.length, 3);
      await backend.stop();
      await gone(pids);
    } finally {
      await backend.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
