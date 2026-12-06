import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { afterEach, it } from "vitest";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { doctorAuthorityStorage } from "../../../../src/backend/storage/sqlite/storage-doctor.js";
import { childSettledObservationModules } from "../../../support/fixtures/child-execution-workflows.js";
import { plan1ControlledFailureStores } from "../../../support/fixtures/plan1-operation-workflows.js";
import { createDelegationExecutionWorld } from "../../../support/helpers/backend/delegation-execution-world.js";

const world = createDelegationExecutionWorld(childSettledObservationModules);
afterEach(world.cleanup);

async function refreshedParent() {
  let fail = true;
  const f = await world.fixture(plan1ControlledFailureStores(() => fail), "fail", childSettledObservationModules);
  await f.execution.execute(f.run, world.SIGNAL);
  await f.execution.step(f.run, world.SIGNAL);
  await f.execution.step(f.run, world.SIGNAL);
  const parent = f.database.authority.runs.get(f.run.envelope.runId);
  assert.ok(parent?.completion?.kind === "done");
  fail = false;
  for (const child of f.database.authority.runs.listChildren(parent.envelope.runId)) {
    assert.equal(f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "retry", source: "dashboard",
      requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(),
      target: { runId: child.envelope.runId, expectedVersion: child.version } }).state, "applied");
  }
  for (let step = 0; step < 4; step += 1) {
    const current = f.database.authority.runs.get(parent.envelope.runId);
    if (current?.lifecycle.state === "terminal" && current.version > parent.version) break;
    await f.execution.step(f.run, world.SIGNAL);
  }
  const refreshed = f.database.authority.runs.get(parent.envelope.runId);
  assert.ok(refreshed?.completion?.kind === "done" && refreshed.completion.expectedVersion > parent.completion.expectedVersion);
  const doctor = () => doctorAuthorityStorage(f.profile.admission, {
    stateRootTrustAnchor: dirname(f.stateRoot), stateRoot: f.stateRoot, authorityPath: f.path,
    backupDirectory: join(f.stateRoot, "backups", "authority"), busyTimeoutMs: 250,
  }, f.clock);
  return { f, refreshed, doctor };
}

it("reconciles span authority after a member Retry refreshes a finished parent and it finishes again", async () => {
  const { doctor } = await refreshedParent();
  const report = await doctor();
  assert.equal(report.spanAuthority.state, "reconciled", JSON.stringify(report.spanAuthority));
});

it("still degrades span authority for a run end after the terminal run span from the same claim", async () => {
  const { f, refreshed, doctor } = await refreshedParent();
  const { runId, attempt, traceId, workflow } = refreshed.envelope;
  createTimelineEmitter({ repository: f.database.authority.timelineEvents, clock: f.clock, pid: 4242 }).emit({
    workflow, runId, attempt, traceId, t: "span.ended", kind: "run", ts: f.clock.now().toISOString(), spanPath: traceId,
    claimGeneration: refreshed.claimGeneration, outcome: "done",
  });
  const report = await doctor();
  assert.equal(report.spanAuthority.state, "degraded", JSON.stringify(report.spanAuthority));
  const problem = report.spanAuthority.state === "degraded"
    ? report.spanAuthority.problems.find(entry => entry.state === "malformed" && entry.runId === runId) : undefined;
  assert.ok(problem?.state === "malformed");
  assert.match(problem.summary, /appears after its terminal run span/u);
});
