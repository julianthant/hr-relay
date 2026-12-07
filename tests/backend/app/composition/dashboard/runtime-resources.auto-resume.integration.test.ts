import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "vitest";
import { composeDashboardRuntime } from "../../../../../src/backend/app/composition/dashboard/compose.js";
import { composeProfileRuntime } from "../../../../../src/backend/app/composition/profile-runtime.js";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { requireLifecycleApplied, RunRecordService } from "../../../../../src/backend/runs/lifecycle/run-record-service.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { healthyRuntimePreflightRunners } from "../../../../support/fixtures/preflight-seams.js";
import { createBoundProfileFixture } from "../../../../support/helpers/admission-fixture.js";
import { runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";

it("resumes shutdown and sign-out pauses when the signed-in dashboard starts", async () => {
  const f = await createBoundProfileFixture();
  const clock = manualClock(new Date("2026-10-21T12:00:00.000Z"));
  const runtime = composeProfileRuntime({ admission: f.machine, clock, hostFacts: { primaryDisplay: null } });
  let dashboard: Awaited<ReturnType<typeof composeDashboardRuntime>> | undefined;
  try {
    for (const name of ["package.json", "package-lock.json"]) copyFileSync(name, join(f.workspace, name));
    const active = runtime.storage.session.signIn({ email: "fixture@ucsd.edu", password: "disposable-fixture-password", at: clock.now().toISOString() });
    assert.ok(active.state === "active");
    const { database } = runtime.storage.selectedContext(active.token);
    const config = database.authority.runtimeConfig.get(); assert.ok(config);
    const service = new RunRecordService({ database, clock, ids: { uuid: randomUUID },
      publishQueued: () => { throw new Error("fixture only resumes existing runs"); } });
    const paused = (["shutdown", "sign-out", "operator"] as const).map((origin, index) => {
      const seed = runRecordOf({ seed: 710 + index, descriptor: personLookupDescriptor, enqueuedAt: clock.now().toISOString() });
      const run = RunRecordSchema.parse({ ...seed, envelope: { ...seed.envelope, dryRun: true,
        configSnapshotId: config.configSnapshotId, configFingerprint: config.configFingerprint } });
      assert.equal(database.authority.runs.enqueue(run).state, "inserted");
      return requireLifecycleApplied(service.pause({ commandId: randomUUID(), runId: run.envelope.runId, expectedVersion: run.version, origin }));
    });
    clock.advanceWall(24 * 60 * 60 * 1000);

    dashboard = await composeDashboardRuntime({ admission: f.machine, lifetimeLock: f.lifetime, repoRoot: f.workspace,
      profile: { runtime, token: active.token }, isolation: rebuildRuntimeIsolation, clock, env: {}, backendPortOverride: 0,
      frontendPortOverride: 0, preflightRunnerFactory: healthyRuntimePreflightRunners,
      workerProcess: { spawn() { throw new Error("fixture forbids real workers"); } } });

    for (const previous of paused) {
      const { runId } = previous.envelope;
      const current = database.authority.runs.get(runId); assert.ok(current);
      if (previous.pause?.origin === "operator") {
        assert.deepEqual(current, previous);
        assert.equal(database.authority.lifecycleJournal.findRunResume(runId), undefined);
      } else {
        assert.equal(current.pause, undefined);
        assert.equal(current.lifecycle.state, "queued");
        assert.equal(current.version, previous.version + 1);
        assert.equal(current.envelope.dryRun, true);
        assert.equal(database.authority.lifecycleJournal.findRunResume(runId)?.request.operation, "resume");
      }
    }
  } finally {
    try { if (dashboard === undefined) await runtime.logout.close(); else await dashboard.stop(); }
    finally { await f.close(); }
  }
});
