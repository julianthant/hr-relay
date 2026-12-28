import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { afterEach, it } from "vitest";
import { claimWithPreflight } from "../../../../src/backend/app/preflight/worker-admission.js";
import { workerRunLifecyclePort } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { runWorkerLoop } from "../../../../src/backend/runtime/workers/worker-loop.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { PreflightRunnerTimeoutError, requiredPreflightChecks } from "../../../../src/models/preflight/preflight.js";
import { PREFLIGHT_CHECKS } from "../../../../src/models/runtime/runtime-dependencies.js";
import { WorkerIdSchema } from "../../../../src/rules/identity/ids.js";
import { createPreflightAdmission, PreflightAdmissionScopeSchema } from "../../../../src/rules/preflight/preflight-admission.js";
import { testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { createOcrReviewWorld } from "../../../support/helpers/backend/ocr-review-world.js";
import { captureLogs } from "../../../support/helpers/storage/captured-logs.js";
import { duoCeremonyGatesOver } from "../../../support/helpers/duo-ceremony-fixtures.js";

const world = createOcrReviewWorld();
afterEach(world.cleanup);

it("records the timed-out check in the waiting Emergency Contact member's Logs during claim retries", async () => {
  const f = await world.fixture({ coordinator: true, record: true, pageCount: 1, dryRun: true });
  const stop = new AbortController();
  assert.equal(f.canonical.kernel.execute(f.command("correct-ocr-record", 1)).state, "applied");
  assert.equal(f.canonical.kernel.execute(f.approval()).state, "applied");
  assert.equal((await f.canonical.step(f.parentRun, stop.signal)).outcome.state, "done");
  assert.equal((await f.canonical.step(f.parentRun, stop.signal)).outcome.state, "yielded-delegation");
  const { database, clock, harness, canonical, root } = f;
  const [member] = database.authority.runs.listByWorkflow("emergency-contact-member");
  assert.ok(member?.lifecycle.state === "queued");
  const { runId, configFingerprint, configSnapshotId, contractFingerprint } = member.envelope;
  const scope = PreflightAdmissionScopeSchema.parse({ configSnapshotId, configFingerprint,
    descriptorFingerprint: contractFingerprint, requestedCapabilities: ["executor.run"] });
  const { scheduler } = harness;
  const required = requiredPreflightChecks(scope.requestedCapabilities);
  let timeouts = 0;
  const admission = createPreflightAdmission({ clock, scheduler, validate() {},
    runners: () => PREFLIGHT_CHECKS.filter(spec => required.includes(spec.id)).map(spec => ({
      check: spec.id, kind: spec.runner,
      async run(context) {
        if (spec.id === "authority.health") {
          timeouts += 1;
          throw new Error("Private detector context", { cause: new PreflightRunnerTimeoutError(spec.id, context.timeoutMs) });
        }
        return { check: spec.id, state: "healthy" as const, summary: "Fixture healthy" };
      },
    })),
  });
  const unexpected = (): never => assert.fail("timed-out preflight must not prepare browser resources");
  const preflight = { admission, currentScope: () => scope, runScope: () => scope, workerScope: () => scope,
    descriptor: () => root.descriptor, prepareSession: unexpected };
  const { workerId } = testWorkerLifetime(database, root.descriptor.id, 1);
  const logs = captureLogs(database);
  const refusals: string[] = [];
  const idleRepollMs = 1_000;
  const looping = runWorkerLoop({ ...harness.deps, authority: database, descriptor: root.descriptor, stores: f.stores,
    workflowId: root.descriptor.id, workerId: WorkerIdSchema.parse(workerId), lifecycle: workerRunLifecyclePort(canonical.lifecycle),
    sessionFactory: harness.sessions.factory, duoCeremony: duoCeremonyGatesOver(database, clock),
    sessionAcquireMs: 20_000, heartbeatIntervalMs: 500, idleRepollMs, stopSignal: stop.signal, exitWhenIdle: false,
    taskNotes: createNoteTimelineWriter({ clock, repository: database.authority.timelineEvents }),
    onStanding: standing => { if (standing !== undefined) refusals.push(standing.code); },
    claimNext: request => claimWithPreflight({ preflight, signal: stop.signal, prepareRun: unexpected,
      candidateCurrent: run => database.authority.runs.get(run.envelope.runId)?.version === run.version,
      claim: admit => canonical.lifecycle.claimNext({ commandId: request.commandId, workflow: request.workflow,
        workerId: request.workerId, runtimeConfig: selectRunRuntime(database.authority) }, admit),
    }),
  });
  try {
    await Promise.race([setImmediate(), looping]);
    assert.deepEqual(refusals, ["PREFLIGHT_TIMEOUT"]);
    const retry = scheduler.pending().find(timer => timer.deadlineMonotonicMs === clock.monotonicMs() + idleRepollMs);
    assert.ok(retry);
    retry.fire();
    await Promise.race([setImmediate(), looping]);
    assert.deepEqual(refusals, ["PREFLIGHT_TIMEOUT", "PREFLIGHT_TIMEOUT"]);
    assert.equal(timeouts, 2);
    assert.deepEqual(database.authority.runs.get(runId), member);
    const notes = logs.timeline().flatMap(({ payload }) => payload.kind === "note" && "runId" in payload.note
      ? [{ runId: payload.note.runId, level: payload.note.level, message: payload.note.message }] : []);
    assert.deepEqual(notes, [{ runId, level: "warn", message: "PREFLIGHT_TIMEOUT (authority.health). Check Settings › Preflight." }]);
  } finally {
    stop.abort();
    try { await looping; } finally { logs.unbind(); }
  }
});
