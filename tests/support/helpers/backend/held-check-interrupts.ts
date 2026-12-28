import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lifecycleCommandId, requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { testRunService, testWorkerLifetime } from "../../fixtures/run-lifecycle-fixtures.js";
import { WRITE_FIXTURE_RUN_ID as runId } from "../../fixtures/write-sequencer-contracts.js";
import { writeFixtureDescriptor } from "../../fixtures/write-sequencer-descriptors.js";
import type { createParkedWriteRoundTripTestWorld } from "./parked-write-round-trip-world.js";

type Harness = Awaited<ReturnType<ReturnType<typeof createParkedWriteRoundTripTestWorld>["roundTrip"]>>;

export function operatorEdit({ kernel, database, clock }: Harness, type: "pause" | "resume") {
  const current = database.authority.runs.get(runId);
  assert.ok(current);
  const result = kernel.execute({ family: "run", type, commandId: randomUUID(), target: { runId, expectedVersion: current.version },
    requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard" });
  assert.equal(result.state, "applied");
  const next = database.authority.runs.get(runId);
  assert.ok(next);
  assert.equal(next.version, current.version + 1);
  assert.deepEqual(next.envelope, current.envelope);
  assert.equal(next.claimGeneration, current.claimGeneration);
  assert.deepEqual(next.lifecycle, current.lifecycle);
  if (type === "resume") assert.equal(next.pause, undefined);
  if (type === "pause") assert.equal(next.pause?.commandId, lifecycleCommandId("operator-pause", result.commandId));
  return next;
}

export function historicalRelease(harness: Harness, boundary: "raced" | "released" | "overlap", fault?: "preclaim" | "stale release") {
  const { database, clock } = harness;
  const service = testRunService(database, clock);
  const workflow = writeFixtureDescriptor.id;
  const { workerId } = testWorkerLifetime(database, workflow, 1);
  const claimed = requireLifecycleApplied(service.claimNext({ commandId: randomUUID(), workerId, workflow, runtimeConfig: selectRunRuntime(database.authority) }));
  assert.ok(claimed.lifecycle.state === "claimed");
  const { lifecycle: { claimedAt }, claimGeneration: generation } = claimed;
  const claim = { workerId, claimGeneration: generation };
  const advance = (state: "validating" | "running", version: number, currentNodeId?: string) => requireLifecycleApplied(service.workerTransition({
    commandId: lifecycleCommandId("executor-transition", { runId, generation, version }), runId, claim,
    lifecycle: { state, claimedAt, workerId, heartbeatAt: claimedAt, ...(currentNodeId ? { currentNodeId } : {}) },
  }));
  if (boundary === "raced") operatorEdit(harness, "pause");
  let current = advance("validating", claimed.version - Number(fault === "preclaim"));
  let withdrawn: string | undefined;
  if (boundary !== "raced") {
    current = advance("running", current.version);
    const pending = operatorEdit(harness, "pause");
    if (boundary === "released") {
      withdrawn = pending.pause?.commandId;
      current = operatorEdit(harness, "resume");
    } else {
      current = advance("running", current.version, claimed.envelope.startAt);
      current = requireLifecycleApplied(service.renewClaim({ commandId: randomUUID(), runId, claim }));
      assert.equal(current.pause?.commandId, pending.pause?.commandId);
    }
  }
  assert.equal(Boolean(current.pause), boundary !== "released");
  const pauseId = fault === "stale release" ? withdrawn : current.pause?.commandId;
  const commandId = lifecycleCommandId("executor-pause", { runId, generation, ...(pauseId ? { commandId: pauseId } : {}) });
  const released = requireLifecycleApplied(service.acknowledgePause({ commandId, runId, claim }));
  assert.deepEqual(released.lifecycle, { state: "queued", requeuedFrom: "recovery" });
  assert.equal(released.pause?.commandId, current.pause?.commandId);
  return released;
}
