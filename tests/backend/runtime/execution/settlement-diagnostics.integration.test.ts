import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { executeClaimedRun } from "../../../../src/backend/runtime/execution/run-executor.js";
import { WriteParkedError } from "../../../../src/backend/runtime/execution/run-execution-write.js";
import { WorkerLogChannelError } from "../../../../src/backend/storage/events/log-mutations.js";
import { absentProbeEvidence, WRITE_FIXTURE_NODE_ID, WRITE_FIXTURE_NOW, writeFixtureSaveDescriptor } from "../../../support/fixtures/write-sequencer-fixtures.js";
import { createRunExecutorTestWorld, directUcpathSearchFixtureTask, registryWithUcpathSearch } from "../../../support/helpers/backend/run-executor-world.js";
import { createWriteSequencerTestWorld } from "../../../support/helpers/backend/write-sequencer-world.js";
import { healthyCrmDriver, healthyUcpathDriver, personLookupQueuedRun, recordingLogger, sessionFactoryHarness } from "../../../support/helpers/phase1f-executor-harness.js";

const runWorld = createRunExecutorTestWorld();
const writeWorld = createWriteSequencerTestWorld();
afterEach(runWorld.cleanup);
afterEach(writeWorld.cleanup);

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
      let failureAtDelivery: string | undefined;
      const result = await executeClaimedRun({ ...harness.deps, log: logger.log, emitter: { emit(event) {
        if (event.t === "span.ended" && event.kind === "task" && event.outcome === "failed") {
          const lifecycle = database.authority.runs.get(runId)?.lifecycle;
          if (lifecycle?.state === "terminal" && lifecycle.outcome === "failed" && lifecycle.failureId !== undefined
            && database.authority.failures.get(lifecycle.failureId)?.summary.includes(original)) failureAtDelivery = lifecycle.failureId;
          throw new WorkerLogChannelError(new Error("injected failed span append"));
        }
        harness.deps.emitter.emit(event);
      } } }, { ...claimed, signal: runWorld.SIGNAL });
      assert.ok(result.state === "failed");
      assert.equal(failureAtDelivery, result.failureId);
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
      const outcome = await executeClaimedRun({ ...harness.deps, log: logger.log, async flushDiagnostics() {
        const observation = harness.emitter.events().find(event => event.t === "data.observed");
        if (observation?.t !== "data.observed" || durableAtFlush !== undefined) return;
        durableAtFlush = database.authority.runCheckpoints.latest(workflow, itemId, observation.nodeId) !== undefined
          && database.authority.runStateFacts.list(runId).some(({ fact }) =>
            fact.kind === "step-finished" && fact.execution === observation.spanPath && fact.outcome === "done");
        throw rejection;
      } }, { ...claimed, signal: runWorld.SIGNAL });
      assert.equal(outcome.state, "done");
      assert.equal(durableAtFlush, true);
    } else {
      const expected = boundary === "verified Save" ? "committed" : "parked";
      let statusAtFlush: string | undefined;
      let checkedAfterClick = false;
      const harness = await writeWorld.harness({ log: logger.log, async flushDiagnostics() {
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
      assert.equal(writeWorld.intentByKey(harness.database)?.status, expected);
      assert.equal(harness.world.events.filter(event => event.startsWith("commit-click:")).length, 1);
    }
    assert.ok(logger.entries().some(entry => entry === "warn:Settlement diagnostic flush failed."));
  },
);
