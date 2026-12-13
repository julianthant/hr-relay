import assert from "node:assert/strict";
import { DuoTerminalRefusalError } from "../../../../src/backend/systems/browser-shared/login-contract.js";
import { createWorkerDirectiveTestWorld } from "../../../support/helpers/backend/worker-directive-world.js";
import { setImmediate } from "node:timers";
import { afterEach, describe, it, vi } from "vitest";
import { runWorkerLoop } from "../../../../src/backend/runtime/workers/worker-loop.js";
import { UUID_5, UUID_7 } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { WorkerIdSchema } from "../../../../src/rules/identity/ids.js";
import { createOcrReviewWorld } from "../../../support/helpers/backend/ocr-review-world.js";
import { testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { duoCeremonyGatesOver } from "../../../support/helpers/duo-ceremony-fixtures.js";
import { EXECUTOR_EID, personLookupQueuedRun } from "../../../support/helpers/phase1f-executor-harness.js";
import { createDebugEventWriter } from "../../../../src/backend/logs/debug-events.js";
import { descriptorRuntimeNodes } from "../../../../src/workflow-kit/workflow.js";
import { taskStoreRegistry } from "../../../../src/backend/app/registries/task-registry.js";
import { emergencyContactModule, personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import { captureLogs } from "../../../support/helpers/storage/captured-logs.js";

const ocr = createOcrReviewWorld();
afterEach(ocr.cleanup);

const { loopHarness, cleanup } = createWorkerDirectiveTestWorld();

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanup();
});

describe("worker run loop", () => {
  for (const recover of [false, true]) it(`claims a cold delegated Person Lookup on an Emergency Contact worker (Duo recovery ${recover})`, async () => {
    const f = await ocr.fixture({ coordinator: true, record: true, pageCount: 2, employeeIds: [EXECUTOR_EID, null],
      failManualPageOnce: 2, stopAfterPageFailure: true, dryRun: true });
    const signal = new AbortController().signal;
    const admitted = await f.canonical.step(f.parentRun, signal);
    assert.equal(admitted.outcome.state, "yielded-delegation");
    const lookup = f.database.authority.runs.listChildren(f.run.envelope.runId).find(child => child.envelope.workflow === "person-lookup");
    assert.equal(lookup?.lifecycle.state, "queued");
    const home = emergencyContactModule.descriptor;
    const owner = testWorkerLifetime(f.database, home.id, 1);
    const runtime = f.database.authority.runtimeConfig.get(); assert.ok(runtime);
    const starts: string[] = [];
    const discards: string[] = [];
    let claimed = false;
    const report = await runWorkerLoop({
      ...f.harness.deps, authority: f.database, workflowId: home.id, workerId: WorkerIdSchema.parse(owner.workerId), descriptor: home,
      lifecycle: f.canonical.lifecycle, stopSignal: signal, heartbeatIntervalMs: 500, idleRepollMs: 1000, exitWhenIdle: true,
      sessionAcquireMs: 30_000, duoCeremony: duoCeremonyGatesOver(f.database, f.clock),
      browserScreenshotCapture: { capture: async () => undefined },
      controlPoll: () => claimed ? "stop" : "run",
      resolveExecution: run => {
        assert.equal(run.envelope.runId, lookup?.envelope.runId);
        return { descriptor: personLookupDescriptor, stores: f.stores };
      },
      claimNext: request => {
        const next = f.canonical.lifecycle.claimNext({ commandId: request.commandId, workflow: request.workflow,
          workerId: request.workerId, runtimeConfig: { generation: runtime.generation,
          settingsRevision: runtime.settingsRevision, settingsFingerprint: runtime.settingsFingerprint, configFingerprint: runtime.configFingerprint } });
        assert.ok("run" in next && next.run.envelope.runId === lookup?.envelope.runId);
        claimed = true;
        return next;
      },
      sessionFactory: {
        ...f.harness.sessions.factory,
        discardProfile: async input => { discards.push(input.system); return { profileDirectory: "/fixture/profile" }; },
        open: async input => {
          const resource = await f.harness.sessions.factory.open(input);
          return { ...resource, authentication: { authenticate: (system, options) => input.duoCeremony.withCeremony(async () => {
            starts.push(system);
            if (recover && starts.length === 1) {
              throw new DuoTerminalRefusalError(system, "synthetic refusal", "https://duosecurity.com/");
            }
            return resource.authentication.authenticate(system, options);
          }) } };
        },
      },
    });
    assert.deepEqual(report.outcomes.map(outcome => outcome.state), ["done"]);
    assert.deepEqual(starts, recover ? ["ucpath", "ucpath", "crm"] : ["ucpath", "crm"]);
    assert.deepEqual(discards, recover ? ["ucpath"] : []);
  });

  it("uses the home descriptor's acquisition cap when a hosted lookup loses its required capture", async () => {
    const harness = await loopHarness();
    harness.authority.database.authority.runs.enqueue(personLookupQueuedRun());
    const report = await runWorkerLoop({
      ...harness.deps,
      descriptor: emergencyContactModule.descriptor,
      resolveExecution: () => ({ descriptor: personLookupDescriptor, stores: taskStoreRegistry }),
      browserScreenshotCapture: { capture: async ({ trigger }) => {
        if (trigger.kind === "task-point" && trigger.nodeId === "searching") throw new Error("synthetic required capture failure");
      } },
    });
    assert.deepEqual(report.outcomes.map(({ state }) => state), ["failed"]);
    assert.equal(report.closure, "proved");
    assert.equal(harness.sessions.opens("ucpath"), 1);
    assert.deepEqual(harness.sessions.closeReasons(), ["worker-stop"]);
  });

  it("keeps sessions across consecutive child runs of one workflow under a parent-workflow home", async () => {
    const harness = await loopHarness();
    const home = emergencyContactModule.descriptor;
    assert.ok(descriptorRuntimeNodes(home).some(node => node.kind === "child-run"));
    harness.authority.database.authority.runs.enqueue(personLookupQueuedRun());
    harness.authority.database.authority.runs.enqueue(personLookupQueuedRun({ runId: UUID_5, itemId: UUID_7 }));
    const report = await runWorkerLoop({ ...harness.deps, descriptor: home,
      resolveExecution: run => run.envelope.workflow === personLookupDescriptor.id ? { descriptor: personLookupDescriptor, stores: taskStoreRegistry } : undefined });
    assert.deepEqual(report.outcomes.map(({ state }) => state), ["done", "done"]);
    assert.equal(report.closure, "proved");
    assert.equal(harness.sessions.opens("ucpath"), 1);
    assert.equal(harness.sessions.opens("crm"), 1);
    assert.deepEqual(harness.sessions.closeReasons(), ["worker-stop", "worker-stop"]);
  });

  it("parks sessions once when a parent-workflow worker finds nothing eligible", async () => {
    const harness = await loopHarness();
    harness.authority.database.authority.runs.enqueue(personLookupQueuedRun());
    const transitions: [string, string, number][] = [];
    const writer = createDebugEventWriter({ clock: harness.authority.clock, repository: harness.authority.database.authority.timelineEvents, build: "test" });
    const logs = captureLogs(harness.authority.database);
    let claims = 0;
    const looping = runWorkerLoop({ ...harness.deps, exitWhenIdle: false, descriptor: emergencyContactModule.descriptor,
      debugEvents: { emit: (...args) => {
        const published = logs.debug().length;
        const written = writer.emit(...args);
        const record = logs.debug()[published];
        const { payload, occurredAt } = record ?? { payload: undefined, occurredAt: "" };
        if (payload?.kind === "debug" && payload.event.area === "worker-lifecycle" && payload.event.reason !== undefined) {
          transitions.push([payload.event.reason, occurredAt, harness.sessions.closeReasons().length]);
        }
        return written;
      } },
      resolveExecution: run => run.envelope.workflow === personLookupDescriptor.id ? { descriptor: personLookupDescriptor, stores: taskStoreRegistry } : undefined,
      claimNext: (request, sessions) => {
        claims += 1;
        if (claims === 3) harness.stop.abort();
        return harness.deps.claimNext(request, sessions);
      } });
    const idleTimer = () => harness.scheduler.pending().find(entry => entry.deadlineMonotonicMs - harness.authority.clock.monotonicMs() === 1_000);
    while (idleTimer() === undefined) await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(harness.sessions.closeReasons(), ["parked", "parked"]);
    idleTimer()?.fire();
    const report = await looping;
    assert.deepEqual(report.outcomes.map(({ state }) => state), ["done"]);
    assert.equal(report.closure, "proved");
    const at = harness.authority.clock.now().toISOString();
    assert.deepEqual(transitions, [["worker-idle", at, 0], ["sessions-parking", at, 0]]);
    assert.equal(harness.sessions.opens("ucpath"), 1);
    assert.deepEqual(harness.sessions.closeReasons(), ["parked", "parked"]);
  });
});
