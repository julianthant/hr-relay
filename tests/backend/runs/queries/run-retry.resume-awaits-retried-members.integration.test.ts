import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { createApplicationLifecycle } from "../../../../src/backend/runs/lifecycle/application-lifecycle.js";
import { childExecutionParallelRoot as root, childExecutionParallelModules as modules, childWaitModules } from "../../../support/fixtures/child-execution-workflows.js";
import { plan1TransientFailureStores } from "../../../support/fixtures/plan1-operation-workflows.js";
import { createDelegationExecutionWorld } from "../../../support/helpers/backend/delegation-execution-world.js";
import { testWorkerLifetime, testWorkerPorts } from "../../../support/fixtures/run-lifecycle-fixtures.js";

const RESUME_AWAITS_RETRIES = "Retried members are still running. Resume when they finish.";
const world = createDelegationExecutionWorld({ root, modules });
afterEach(world.cleanup);

async function pausedParentWithRetriedMember() {
  const f = await world.fixture(plan1TransientFailureStores(() => {}), "fail", childWaitModules("manual"));
  await f.execution.step(f.run, world.SIGNAL);
  await f.execution.step(f.run, world.SIGNAL);
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "failed");
  const middleId = f.database.authority.runs.listChildren(f.run.envelope.runId)[0]?.envelope.runId; assert.ok(middleId);
  const failed = f.database.authority.runs.listChildren(middleId)[0]; assert.ok(failed?.lifecycle.state === "terminal");
  const command = (type: "pause" | "resume" | "retry" | "cancel", runId: string) => {
    const target = f.database.authority.runs.get(runId); assert.ok(target);
    return f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type, source: "dashboard", requestedBy: "local-operator",
      requestedAt: f.clock.now().toISOString(), target: { runId, expectedVersion: target.version } });
  };
  assert.equal(command("pause", middleId).state, "applied");
  assert.equal(command("resume", middleId).state, "applied");
  assert.equal(command("retry", failed.envelope.runId).state, "applied");
  assert.equal(f.database.authority.runs.get(middleId)?.pause?.state, "paused");
  const descriptors = { resolve: (id: string) => f.modules.find(module => module.descriptor.id === id)?.descriptor };
  const projection = createOperatorProjection({ database: f.database, reader: f.execution.lifecycle, descriptors,
    stateRoot: f.stateRoot, clock: f.clock, appVersion: "0.1.0", descriptorSetHash: f.run.envelope.contractFingerprint,
    ledger: { foldActivityRange: () => { throw new Error("unrequested activity"); } } });
  projection.rebuildFromTimeline();
  const lifecycle = createApplicationLifecycle({ database: f.database, requestQuit() {}, onFailure: error => { throw error; } });
  const resumeUnavailable = () => lifecycle.snapshot().targets.find(target => target.runId === middleId)?.resumeUnavailable;
  return { f, command, middleId, projection, resumeUnavailable };
}

it("withholds Resume with its catalogued reason while a retried member runs and serves it once the member settles", async () => {
  const { f, command, middleId, projection, resumeUnavailable } = await pausedParentWithRetriedMember();
  const waiting = projection.queueSurface(middleId);
  assert.equal(waiting?.pauseControl?.state, "paused");
  assert.equal(waiting.pauseControl.command, undefined);
  assert.ok(!waiting.actions.some(action => action.kind === "command" && action.command === "resume"));
  assert.deepEqual(waiting.liveMessage, { state: "present", value: RESUME_AWAITS_RETRIES });
  assert.equal(resumeUnavailable(), true);
  assert.equal(command("resume", middleId).state, "rejected");

  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "done");
  projection.ingestAuthority();
  const settled = projection.queueSurface(middleId);
  assert.equal(settled?.pauseControl?.command, "resume");
  assert.equal(resumeUnavailable(), false);
  assert.ok(settled.actions.some(action => action.kind === "command" && action.command === "resume"));
  assert.deepEqual(settled.liveMessage, { state: "present", value: "Pause recorded. Resume to continue." });
  assert.equal(command("resume", middleId).state, "applied");
});

it("drops the retry wait reason while a Stop waits on the claimed retried member", async () => {
  const { f, command, middleId, projection } = await pausedParentWithRetriedMember();
  const retried = f.database.authority.runs.listChildren(middleId).find(child => child.lifecycle.state !== "terminal"); assert.ok(retried);
  const descriptor = f.modules.find(module => module.descriptor.id === f.run.envelope.workflow)?.descriptor; assert.ok(descriptor);
  testWorkerPorts(f.database, f.clock, { path: f.path, descriptor, poolIndex: 1 });
  const { workerId } = testWorkerLifetime(f.database, descriptor.id, 1);
  const runtime = f.database.authority.runtimeConfig.get(); assert.ok(runtime);
  const claimed = f.execution.lifecycle.claimNext({ commandId: randomUUID(), workflow: descriptor.id, workerId, runtimeConfig: {
    generation: runtime.generation, settingsRevision: runtime.settingsRevision,
    settingsFingerprint: runtime.settingsFingerprint, configFingerprint: runtime.configFingerprint } });
  assert.ok(claimed.state === "applied" && "run" in claimed);
  assert.equal(claimed.run.envelope.runId, retried.envelope.runId);
  assert.equal(command("cancel", middleId).state, "applied");
  const stopping = f.database.authority.runs.get(middleId);
  assert.ok(stopping !== undefined && stopping.lifecycle.state !== "terminal");
  assert.equal(stopping.cancelRequested, true);
  projection.ingestAuthority();
  const row = projection.queueSurface(middleId);
  assert.ok(row !== undefined);
  assert.notDeepEqual(row.liveMessage, { state: "present", value: RESUME_AWAITS_RETRIES });
});
