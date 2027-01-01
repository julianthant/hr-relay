import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { benchAdmission } from "../../../../scripts/bench/bench-store.js";
import { inBenchWorkspace } from "../../../../scripts/bench/bench-workspace.js";
import { startBenchRuntime } from "../../../../scripts/bench/profile-launch.js";
import { assertSeededNativeCounts, nativeStatePath } from "../../../../scripts/bench/seeded-store.js";
import { bindSeededWorkspace } from "../../../../scripts/bench/seeded-store-binding.js";
import { SeededStoreSizeSchema } from "../../../../scripts/bench/seeded-store-options.js";
import { isDirectExecution } from "../../../../scripts/test/scope-files.js";
import { GATE_PARK_WATCH_MS } from "../../../../src/backend/app/composition/dashboard/timeline.js";
import { composeProfileRuntime } from "../../../../src/backend/app/composition/profile-runtime.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { acquireRuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { DebugTimelineAppendSchema } from "../../../../src/backend/storage/events/log-mutations.js";
import { activeLogWriter } from "../../../../src/backend/storage/events/log-writer.js";
import { systemClock } from "../../../../src/rules/time/clock.js";

async function exercise(workspace: string, lock: Awaited<ReturnType<typeof acquireRuntimeLifetimeLock>>) {
  const admission = benchAdmission(workspace, "exclusive", lock);
  try {
    const owner = composeProfileRuntime({ admission, clock: systemClock, hostFacts: { primaryDisplay: null } });
    try {
      const selected = owner.storage.session.openInstallationPerson({ at: systemClock.now().toISOString() });
      assert.equal(selected.state, "active");
      const { database } = owner.storage.selectedContext(selected.token);
      assertSeededNativeCounts(database, SeededStoreSizeSchema.parse({ runs: 913, pausedRuns: 20, mix: "unfinished" }));
      const runtime = await startBenchRuntime({ admission, lifetimeLock: lock, repoRoot: process.cwd(),
        profile: { runtime: owner, token: selected.token }, isolation: rebuildRuntimeIsolation,
        workerProcess: { spawn() { throw new Error("seeded-worker-launch-refused"); } },
      });
      await delay(GATE_PARK_WATCH_MS);
      const path = nativeStatePath(workspace);
      const writer = activeLogWriter(path);
      assert.ok(writer);
      const at = systemClock.now().toISOString();
      const receipt = writer.appendDebug(DebugTimelineAppendSchema.parse({
        schemaVersion: 1, eventId: randomUUID(), scope: { kind: "transport", connectionId: randomUUID() },
        occurredAt: at, recordedAt: at, retentionDate: at.slice(0, 10), source: { kind: "native" },
        payload: { kind: "debug", event: { category: "sse", phase: "started", correlationId: randomUUID(), build: "fixture", pid: 1 } },
      }));
      const [result, stopped] = await Promise.allSettled([receipt, runtime.stop()]);
      if (stopped.status === "rejected") throw stopped.reason;
      if (result.status === "rejected") throw result.reason;
      assert.equal(result.value, "inserted");
      assert.equal(activeLogWriter(path), undefined);
    } finally { await owner.logout.close(); }
  } finally { admission.release(); }
}

async function run(workspace: string) {
  await bindSeededWorkspace(workspace);
  const lock = await acquireRuntimeLifetimeLock(0);
  let last = systemClock.monotonicMs();
  let longest = 0;
  const tick = () => {
    const now = systemClock.monotonicMs();
    longest = Math.max(longest, now - last);
    last = now;
  };
  const timer = setInterval(tick, 50);
  try {
    await exercise(workspace, lock);
    tick();
    assert.ok(longest < 15_000, `Main thread stalled for ${longest} ms`);
  } finally {
    clearInterval(timer);
    await lock.close();
  }
}

if (isDirectExecution(import.meta.url)) {
  const workspace = process.argv[2];
  assert.ok(workspace);
  await inBenchWorkspace(workspace, () => run(workspace));
}
