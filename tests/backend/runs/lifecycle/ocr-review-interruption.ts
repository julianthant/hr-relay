import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { createOcrReviewWorld } from "../../../support/helpers/backend/ocr-review-world.js";
import { runClaim } from "../../../../src/models/run/record.js";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";

type Fixture = Awaited<ReturnType<ReturnType<typeof createOcrReviewWorld>["fixture"]>>;

export function createOcrInterruption(f: Fixture) {
  const descriptor = f.root.descriptor;
  const lock = f.admission.lifetime; assert.ok(lock instanceof RuntimeLifetimeLock);
  const owner = testWorkerLifetime(f.database, descriptor.id, 1), { lifecycle } = f.canonical;
  return (runId: string) => {
    const current = f.database.authority.runs.get(runId); assert.ok(current);
    const claimed = runClaim(current) !== undefined ? current : requireLifecycleApplied(lifecycle.claimNext({
      commandId: randomUUID(), workflow: descriptor.id, workerId: owner.workerId, runtimeConfig: selectRunRuntime(f.database.authority),
    }));
    assert.equal(claimed.envelope.runId, runId);
    const claim = runClaim(claimed); assert.ok(claim);
    return requireLifecycleApplied(lifecycle.recoverCrash({ commandId: randomUUID(), runId, expectedVersion: claimed.version,
      claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration },
      now: f.clock.now().toISOString() }, lock));
  };
}
