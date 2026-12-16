import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { executeClaimedRun } from "../../../../src/backend/runtime/execution/run-executor.js";
import { RunControlAbortError } from "../../../../src/backend/runtime/execution/run-execution-outcome.js";
import { WriteParkedError } from "../../../../src/backend/runtime/execution/run-execution-write.js";
import { lifecycleCommandId, requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { WorkerLogChannelError } from "../../../../src/backend/storage/events/log-mutations.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { absentProbeEvidence, WRITE_FIXTURE_NODE_ID, WRITE_FIXTURE_NOW } from "../../../support/fixtures/write-sequencer-contracts.js";
import { writeFixtureSaveDescriptor } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { createRunExecutorTestWorld, directUcpathSearchFixtureTask, registryWithUcpathSearch } from "../../../support/helpers/backend/run-executor-world.js";
import { createWriteSequencerTestWorld } from "../../../support/helpers/backend/write-sequencer-world.js";
import { healthyCrmDriver, healthyUcpathDriver, personLookupQueuedRun, recordingLogger, sessionFactoryHarness } from "../../../support/helpers/phase1f-executor-harness.js";

const runWorld = createRunExecutorTestWorld();
const writeWorld = createWriteSequencerTestWorld();
afterEach(runWorld.cleanup);
afterEach(writeWorld.cleanup);

it("checkpoints and finishes the same task when its start span is rejected", async () => {
  const harness = await runWorld.executorHarness();
  const { database, clock } = harness.authority;
  const logger = recordingLogger();
  const claimed = runWorld.enqueueAndClaim(database, personLookupQueuedRun(), clock.now().toISOString());
  const { runId, workflow, itemId } = claimed.run.envelope;
  let rejectedStep: string | undefined;
  const outcome = await executeClaimedRun({ ...harness.deps, log: logger.log, emitter: { emit(event) {
    if (event.t === "span.started" && event.kind === "task" && event.spanPath.includes("/searching#")) {
      rejectedStep = event.spanPath;
      throw new WorkerLogChannelError(new Error("injected task start append rejection"));
    }
    harness.deps.emitter.emit(event);
  } } }, { ...claimed, signal: runWorld.SIGNAL });

  assert.equal(outcome.state, "done");
  assert.ok(rejectedStep);
  assert.equal(database.authority.runCheckpoints.latest(workflow, itemId, "searching")?.runId, runId);
  assert.deepEqual(database.authority.runStateFacts.list(runId).flatMap(({ fact }) =>
    "execution" in fact && fact.execution === rejectedStep ? [fact.kind === "step-finished" ? fact.outcome : "started"] : []), ["started", "done"]);
  assert.ok(logger.entries().includes("warn:Settlement diagnostic delivery failed."));
});

it("commits the original failure and matching step when diagnostic capture rejects", async () => {
  const original = "synthetic nonretryable task failure";
  const captureError = Object.assign(new Error("injected diagnostic capture rejection"), { code: "SYNTHETIC_CAPTURE_FAILURE" });
  const sessions = sessionFactoryHarness({
    ucpath: () => ({ ...healthyUcpathDriver(), searchPersonOrg: () => Promise.reject(new Error(original)) }),
    crm: () => healthyCrmDriver(),
  });
  const stores = registryWithUcpathSearch(directUcpathSearchFixtureTask);
  const harness = await runWorld.executorHarness({ sessions, stores });
  const { database, clock } = harness.authority;
  const claimed = runWorld.enqueueAndClaim(database, personLookupQueuedRun(), clock.now().toISOString());
  const { runId } = claimed.run.envelope;
  let execution: string | undefined;
  let committed = false;
  let warned: Readonly<{ message: string; fields: unknown }> | undefined;
  const outcome = await executeClaimedRun({ ...harness.deps,
    diagnostics: {
      async captureForFailure({ failure }) { assert.ok(failure.summary.includes(original)); throw captureError; },
      persist() { throw new Error("unexpected diagnostic persistence"); },
      discard() { throw new Error("unexpected diagnostic disposal"); },
    },
    emitter: { emit(event) {
      if (event.t === "span.started" && event.kind === "task" && event.spanPath.includes("/searching#")) execution = event.spanPath;
      harness.deps.emitter.emit(event);
    } },
    log: { ...harness.deps.log, warn(message, fields) { warned = { message, fields }; } },
    lifecycle: { ...harness.deps.lifecycle, terminalize(...args) {
      const terminal = requireLifecycleApplied(harness.deps.lifecycle.terminalize(...args));
      assert.ok(terminal.lifecycle.state === "terminal" && terminal.lifecycle.outcome === "failed" && terminal.lifecycle.failureId);
      assert.ok(database.authority.failures.get(terminal.lifecycle.failureId)?.summary.includes(original));
      assert.ok(execution);
      assert.deepEqual(database.authority.runStateFacts.list(runId).flatMap(({ fact }) =>
        fact.kind === "step-finished" && fact.execution === execution ? [fact.outcome] : []), ["failed"]);
      database.afterAuthorityCommit(() => { committed = true; });
      assert.equal(committed, false);
      return { state: "applied", run: terminal };
    } },
  }, { ...claimed, signal: runWorld.SIGNAL });

  assert.ok(outcome.state === "failed");
  assert.equal(committed, true);
  const stored = database.authority.failures.get(outcome.failureId);
  assert.ok(stored?.summary.includes(original));
  assert.equal(stored?.diagnosticBundleId, undefined);
  assert.deepEqual(warned, { message: "Failure diagnostic capture failed.", fields: { failureId: outcome.failureId, code: captureError.code } });
});

it.each(["stop", "pause"] as const)("settles a mid-task %s before delivering its cancelled span", async control => {
  const logger = recordingLogger();
  const started = Promise.withResolvers<void>();
  const driver = Promise.withResolvers<never>();
  const controller = new AbortController();
  const sessions = sessionFactoryHarness({
    ucpath: () => ({ ...healthyUcpathDriver(), searchPersonOrg() { started.resolve(); return driver.promise; } }),
    crm: () => healthyCrmDriver(),
  });
  const harness = await runWorld.executorHarness({ sessions });
  const { database, clock } = harness.authority;
  const claimed = runWorld.enqueueAndClaim(database, personLookupQueuedRun(), clock.now().toISOString());
  const { runId } = claimed.run.envelope;
  let stateAtDelivery: unknown;
  const executing = executeClaimedRun({ ...harness.deps, log: logger.log, emitter: { emit(event) {
    if (event.t === "span.ended" && event.kind === "task" && event.outcome === "cancelled") {
      const current = database.authority.runs.get(runId);
      const finished = database.authority.runStateFacts.list(runId).some(({ fact }) =>
        fact.kind === "step-finished" && fact.execution === event.spanPath && fact.outcome === "cancelled");
      stateAtDelivery = { lifecycle: current?.lifecycle.state, pause: current?.pause?.state, finished };
      throw new WorkerLogChannelError(new Error("injected cancelled span append"));
    }
    harness.deps.emitter.emit(event);
  } } }, { ...claimed, signal: controller.signal });

  try {
    await started.promise;
    const lifecycle = testRunService(database, clock);
    const current = database.authority.runs.get(runId);
    assert.ok(current);
    const request = { commandId: lifecycleCommandId(`fixture-${control}`, runId), runId, expectedVersion: current.version };
    requireLifecycleApplied(control === "pause" ? lifecycle.pause(request) : lifecycle.transition({ ...request,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: clock.now().toISOString() },
    }));
    controller.abort(new RunControlAbortError());
    assert.deepEqual(await executing, { state: "abandoned", runId, reason: control === "stop" ? "cancelled" : "paused" });
    assert.ok(logger.entries().includes("warn:Settlement diagnostic delivery failed."));
    const settled = database.authority.runs.get(runId);
    if (control === "stop") {
      assert.deepEqual(stateAtDelivery, { lifecycle: "terminal", pause: undefined, finished: true });
      assert.ok(settled?.lifecycle.state === "terminal");
      assert.equal(settled.lifecycle.outcome, "cancelled");
    } else {
      assert.equal(settled?.pause?.state, "paused");
      assert.deepEqual(stateAtDelivery, { lifecycle: settled?.lifecycle.state, pause: "paused", finished: true });
    }
  } finally {
    controller.abort(new RunControlAbortError());
    driver.reject(controller.signal.reason);
    await executing.catch(() => undefined);
  }
});

it("rolls back the failed step with the run failure when terminal settlement is interrupted", async () => {
  const sessions = sessionFactoryHarness({
    ucpath: () => ({ ...healthyUcpathDriver(), searchPersonOrg: () => Promise.reject(new Error("synthetic directory failure")) }),
    crm: () => healthyCrmDriver(),
  });
  const stores = registryWithUcpathSearch(directUcpathSearchFixtureTask);
  const harness = await runWorld.executorHarness({ sessions, stores });
  const { database, clock } = harness.authority;
  const claimed = runWorld.enqueueAndClaim(database, personLookupQueuedRun(), clock.now().toISOString());
  const { runId } = claimed.run.envelope;
  const interrupted = new Error("injected failure settlement rollback");
  let rolledBackFailureId: string | undefined;
  let rolledBackExecution: string | undefined;

  await assert.rejects(executeClaimedRun({ ...harness.deps, lifecycle: { ...harness.deps.lifecycle, terminalize(...args) {
    const terminal = requireLifecycleApplied(harness.deps.lifecycle.terminalize(...args));
    assert.ok(terminal.lifecycle.state === "terminal" && terminal.lifecycle.outcome === "failed");
    rolledBackFailureId = terminal.lifecycle.failureId;
    assert.ok(rolledBackFailureId && database.authority.failures.get(rolledBackFailureId));
    const finished = database.authority.runStateFacts.list(runId).find(({ fact }) =>
      fact.kind === "step-finished" && fact.outcome === "failed")?.fact;
    assert.ok(finished?.kind === "step-finished");
    rolledBackExecution = finished.execution;
    throw interrupted;
  } } }, { ...claimed, signal: runWorld.SIGNAL }), interrupted);

  assert.ok(rolledBackFailureId);
  assert.ok(rolledBackExecution);
  assert.equal(database.authority.failures.get(rolledBackFailureId), undefined);
  assert.equal(database.authority.runs.get(runId)?.lifecycle.state, "running");
  assert.deepEqual(database.authority.runStateFacts.list(runId).flatMap(({ fact }) =>
    "execution" in fact && fact.execution === rolledBackExecution ? [fact.kind] : []), ["step-started"]);
  assert.ok(!harness.emitter.events().some(event => event.t === "span.ended" && event.outcome === "failed"));
});

it.each(["task completion", "terminal task failure", "verified Save", "fallback parking"] as const)(
  "keeps %s durable when settlement diagnostic delivery fails",
  async boundary => {
    const logger = recordingLogger();
    const rejection = new WorkerLogChannelError(new Error("injected worker log flush deadline"));
    if (boundary === "terminal task failure") {
      const original = "synthetic nonretryable directory failure";
      const sessions = sessionFactoryHarness({
        ucpath: () => ({ ...healthyUcpathDriver(), searchPersonOrg: () => Promise.reject(new Error(original)) }),
        crm: () => healthyCrmDriver(),
      });
      const stores = registryWithUcpathSearch(directUcpathSearchFixtureTask);
      const harness = await runWorld.executorHarness({ sessions, stores });
      const { database, clock } = harness.authority;
      const claimed = runWorld.enqueueAndClaim(database, personLookupQueuedRun(), clock.now().toISOString());
      const { runId } = claimed.run.envelope;
      let stateAtDelivery: string | undefined, failureAfterCommit: string | undefined;
      const result = await executeClaimedRun({ ...harness.deps, log: logger.log, emitter: { emit(event) {
        if (event.t === "span.ended" && event.kind === "task" && event.outcome === "failed") {
          stateAtDelivery = database.authority.runs.get(runId)?.lifecycle.state;
          database.afterAuthorityCommit(() => {
            const lifecycle = database.authority.runs.get(runId)?.lifecycle;
            if (lifecycle?.state === "terminal" && lifecycle.outcome === "failed" && lifecycle.failureId !== undefined
              && database.authority.failures.get(lifecycle.failureId)?.summary.includes(original)) failureAfterCommit = lifecycle.failureId;
          });
          throw new WorkerLogChannelError(new Error("injected failed span append"));
        }
        harness.deps.emitter.emit(event);
      } } }, { ...claimed, signal: runWorld.SIGNAL });
      assert.ok(result.state === "failed");
      assert.equal(stateAtDelivery, "running");
      assert.equal(failureAfterCommit, result.failureId);
      assert.ok(database.authority.failures.get(result.failureId)?.summary.includes(original));
      assert.ok(database.authority.runStateFacts.list(runId).some(({ fact }) =>
        fact.kind === "step-finished" && fact.outcome === "failed"));
      assert.ok(logger.entries().includes("warn:Settlement diagnostic delivery failed."));
      return;
    }
    if (boundary === "task completion") {
      const harness = await runWorld.executorHarness();
      const { database, clock } = harness.authority;
      const claimed = runWorld.enqueueAndClaim(database, personLookupQueuedRun({ includeCrmDates: true }), clock.now().toISOString());
      const { runId, workflow, itemId } = claimed.run.envelope;
      let durableAtFlush: boolean | undefined;
      const deliver = { emit(event: Parameters<typeof harness.deps.emitter.emit>[0]) {
        if (event.t === "span.ended" && event.kind === "task" && event.outcome === "done") throw rejection;
        harness.deps.emitter.emit(event);
      } };
      const outcome = await executeClaimedRun({ ...harness.deps, emitter: deliver, log: logger.log, async flushDiagnostics() {
        const observation = harness.emitter.events().find(event => event.t === "data.observed");
        if (observation?.t !== "data.observed" || durableAtFlush !== undefined) return;
        durableAtFlush = database.authority.runCheckpoints.latest(workflow, itemId, observation.nodeId) !== undefined
          && database.authority.runStateFacts.list(runId).some(({ fact }) =>
            fact.kind === "step-finished" && fact.execution === observation.spanPath && fact.outcome === "done");
        throw rejection;
      } }, { ...claimed, signal: runWorld.SIGNAL });
      assert.equal(outcome.state, "done");
      assert.equal(durableAtFlush, true);
      assert.ok(logger.entries().includes("warn:Settlement diagnostic delivery failed."));
    } else {
      const expected = boundary === "verified Save" ? "committed" : "parked";
      let statusAtFlush: string | undefined;
      let statusAtSpan: string | undefined;
      let checkedAfterClick = false;
      const harness = await writeWorld.harness({ log: logger.log, beforeSpanDelivery(event, database) {
        if (event.t !== "span.ended" || event.kind !== "task" || !event.spanPath.includes("/commit#")) return;
        statusAtSpan = writeWorld.intentByKey(database)?.status;
        throw rejection;
      }, async flushDiagnostics() {
        if (checkedAfterClick || !harness.world.events.includes("verify")) return;
        checkedAfterClick = true;
        statusAtFlush = writeWorld.intentByKey(harness.database)?.status;
        throw rejection;
      } });
      const { run, claim: txClaim } = writeWorld.claimRunning(harness.database, harness.clock);
      harness.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
      harness.world.verifyResults.push(expected === "committed"
        ? { state: "present", proof: { transactionId: "T123456" } }
        : absentProbeEvidence(WRITE_FIXTURE_NOW));
      harness.world.onCommitClick = () => assert.equal(writeWorld.intentByKey(harness.database)?.status, "attempting");
      const context = writeWorld.contextFor(run, txClaim, writeFixtureSaveDescriptor);
      if (expected === "committed") {
        assert.deepEqual(await harness.execute(context), { disposition: "committed", proofSource: "normal-output",
          output: { transactionId: "T123456" }, proof: { transactionId: "T123456" } });
        assert.ok(harness.database.authority.runCheckpoints.latest(run.envelope.workflow, run.envelope.itemId, WRITE_FIXTURE_NODE_ID));
      } else {
        await assert.rejects(harness.execute(context), error => error instanceof WriteParkedError && error.parkCode === "unknown");
        assert.equal(harness.database.authority.runs.get(run.envelope.runId)?.lifecycle.state, "parked-write");
        assert.equal(harness.database.authority.runCheckpoints.latest(run.envelope.workflow, run.envelope.itemId, WRITE_FIXTURE_NODE_ID), undefined);
      }
      assert.equal(statusAtFlush, expected);
      assert.equal(statusAtSpan, expected);
      assert.equal(writeWorld.intentByKey(harness.database)?.status, expected);
      assert.equal(harness.world.events.filter(event => event.startsWith("commit-click:")).length, 1);
      assert.ok(logger.entries().some(entry => entry.startsWith("warn:Transaction diagnostic delivery failed.")));
    }
    assert.ok(logger.entries().some(entry => entry === "warn:Settlement diagnostic flush failed."));
  },
);
