import { fenceWriteFixture } from "../../../support/helpers/write-fence-fixture.js";
import { createWriteSequencerTestWorld } from "../../../support/helpers/backend/write-sequencer-world.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import {
  absentProbeEvidence, WRITE_FIXTURE_ITEM_ID, WRITE_FIXTURE_NODE_ID, WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID,
  WRITE_FIXTURE_WORKFLOW_ID, WriteFixtureProofSchema,
} from "../../../support/fixtures/write-sequencer-contracts.js";
import { writeFixtureDescriptor, writeFixtureQueuedRun, writeFixtureSaveDescriptor } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { AtomicWriteCommitStorageStepSchema, SequencedWriteCommitStepSchema } from "../../../support/helpers/synthetic-storage-admission.js";

const {harness, claimRunning, contextFor, intentByKey, attemptingIntentFixture, cleanup } = createWriteSequencerTestWorld();

afterEach(cleanup);

describe("beat ⑤/⑥ — post-fence uncertainty durably parks (never done, never silent)", () => {
  it.each(["probe", "prepare", "commit", "verify"] as const)("keeps the %s finished fact when diagnostic delivery throws", async role => {
    let deliveredAfterFinish: boolean | undefined;
    const h = await harness({ beforeSpanDelivery(event, database) {
      const delivery = role === "commit" ? "transaction.fenced" : "data.observed";
      if (event.t !== delivery || !event.spanPath.includes(`/${role}#`)) return;
      deliveredAfterFinish = database.authority.runStateFacts.list(WRITE_FIXTURE_RUN_ID).some(({ fact }) =>
        fact.kind === "step-finished" && fact.execution === event.spanPath && fact.outcome === "done");
      throw new Error("injected transaction diagnostic delivery failure");
    } });
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
    h.world.verifyResults.push({ state: "present", proof: { transactionId: "T123456" } });
    let diagnosticFailures = 0;
    assert.deepEqual(await h.execute({ ...contextFor(run, claim, writeFixtureSaveDescriptor),
      onDiagnosticDeliveryFailure: () => { diagnosticFailures += 1; } }), {
      disposition: "committed", proofSource: "normal-output", output: { transactionId: "T123456" }, proof: { transactionId: "T123456" },
    });
    assert.equal(deliveredAfterFinish, true);
    assert.equal(diagnosticFailures, 1);
    const finished = h.database.authority.runStateFacts.list(WRITE_FIXTURE_RUN_ID).flatMap(({ fact }) =>
      fact.kind === "step-finished" && fact.execution.includes(`/${role}#`) ? [fact.outcome] : []);
    assert.deepEqual(finished, ["done"]);
    assert.equal(intentByKey(h.database)?.status, "committed");
  });

  it("keeps the dry-run prepare finished fact when observation delivery throws", async () => {
    let deliveredAfterFinish: boolean | undefined;
    const h = await harness({ beforeSpanDelivery(event, database) {
      if (event.t !== "data.observed" || !event.spanPath.includes("/prepare#")) return;
      deliveredAfterFinish = database.authority.runStateFacts.list(WRITE_FIXTURE_RUN_ID).some(({ fact }) =>
        fact.kind === "step-finished" && fact.execution === event.spanPath && fact.outcome === "done");
      throw new Error("injected dry-run diagnostic delivery failure");
    } });
    const { run, claim } = claimRunning(h.database, h.clock, writeFixtureQueuedRun({ dryRun: true }));
    h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
    const preview = await h.executeDryRun(contextFor(run, claim, writeFixtureDescriptor, true));
    assert.equal(preview.outcome.state, "would-prepare");
    assert.equal(deliveredAfterFinish, true);
    assert.equal(intentByKey(h.database), undefined);
  });

  it("keeps the commit lane and session owned until a deadline-ignoring callback actually settles", async () => {
    const h = await harness();
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
    let releaseCallback = (): void => undefined;
    const callbackMaySettle = new Promise<void>((resolve) => {
      releaseCallback = resolve;
    });
    let reportCallbackInFlight = (): void => undefined;
    const callbackInFlight = new Promise<void>((resolve) => {
      reportCallbackInFlight = resolve;
    });
    h.world.afterCommitClickBeforeTaskSettlement = async () => {
      reportCallbackInFlight();
      await callbackMaySettle;
    };

    const execution = h.execute(contextFor(run, claim));
    await callbackInFlight;
    const [commitDeadline] = h.scheduler.pending();
    assert.ok(commitDeadline, "the in-flight commit owns its immutable task deadline");
    commitDeadline.fire();
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(
      h.emitter.events()
        .filter((event) => event.spanPath.includes("/commit#"))
        .map((event) => event.t),
      ["span.started"],
      "deadline alone cannot flush the fenced commit lane before callback settlement",
    );
    assert.equal(intentByKey(h.database)?.status, "attempting", "the unsettled write remains recovery-visible");
    assert.deepEqual(h.sessions.closeReasons(), [], "the callback's transaction session remains open");

    releaseCallback();
    await assert.rejects(execution, /exceeded its immutable 60000ms task deadline/u);
    assert.equal(intentByKey(h.database)?.status, "parked");
    assert.deepEqual(h.sessions.closeReasons(), ["poisoned"]);
  });

  it("settles the verified external commit despite fence-event delivery failure after pre-click recordData", async () => {
    const h = await harness({ emitterThrowsOn: "transaction.fenced" });
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
    h.world.commitRecordsBeforeClick = true;

    assert.deepEqual(await h.execute(contextFor(run, claim)), {
      disposition: "committed", proofSource: "normal-output", output: { transactionId: "T123456" }, proof: { transactionId: "T123456" },
    });

    assert.ok(
      h.world.events.indexOf("commit-click:ucpath.write-fixture.save-submit")
        < h.world.events.indexOf("emitter-throw:transaction.fenced"),
      "the external click must precede the first fallible post-fence span write",
    );
    assert.equal(intentByKey(h.database)?.status, "committed");
  });

  it("runs mandatory saved-effect verification despite its start-span delivery failure", async () => {
    const h = await harness({ emitterThrowsOn: "verify-start" });
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
    h.world.verifyResults.push({ state: "present", proof: { transactionId: "T123456" } });
    const outcome = await h.execute(contextFor(run, claim, writeFixtureSaveDescriptor));
    assert.deepEqual(outcome, { disposition: "committed", proofSource: "normal-output", output: { transactionId: "T123456" }, proof: { transactionId: "T123456" } });
    assert.equal(intentByKey(h.database)?.status, "committed");
    assert.equal(h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID)?.lifecycle.state, "running");
    const checkpoint = h.database.authority.runCheckpoints.latest(
      WRITE_FIXTURE_WORKFLOW_ID, WRITE_FIXTURE_ITEM_ID, WRITE_FIXTURE_NODE_ID);
    assert.ok(checkpoint);
    assert.deepEqual(checkpoint.output.value, { disposition: "committed", proofSource: "normal-output",
      confirmedAt: WRITE_FIXTURE_NOW,
      output: { schemaHash: deriveSchemaHash(WriteFixtureProofSchema, "output"), value: { transactionId: "T123456" } },
      proof: { schemaHash: deriveSchemaHash(WriteFixtureProofSchema, "output"), value: { transactionId: "T123456" } } });
    assert.ok(h.world.events.includes("emitter-throw:verify-start"));
    assert.ok(h.world.events.includes("verify"));
  });
});

describe("beat ⑦ — the whole bundle commits once or not at all", () => {
  // The bundle leaves nothing behind; the sequencer then parks the proven save UNKNOWN in one transition.
  function assertRolledBackAndParked(h: Awaited<ReturnType<typeof harness>>, versionBefore: number | undefined): void {
    const intent = intentByKey(h.database);
    assert.ok(intent?.status === "parked" && intent.parkedCode === "unknown", JSON.stringify(intent?.status));
    assert.equal(
      h.database.authority.runCheckpoints.latest(WRITE_FIXTURE_WORKFLOW_ID, WRITE_FIXTURE_ITEM_ID, WRITE_FIXTURE_NODE_ID),
      undefined,
    );
    const run = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
    assert.ok(run?.lifecycle.state === "parked-write" && run.lifecycle.writeIntentId === intent.writeIntentId);
    assert.equal(run.version, (versionBefore ?? 0) + 1);
  }

  for (const step of AtomicWriteCommitStorageStepSchema.options) {
    it(`rolls back everything when the inner primitive fails after ${step}`, async () => {
      const h = await harness({
        commitHooks: {
          afterStorageStep(failedStep) {
            if (failedStep === step) throw new Error(`injected failure after ${failedStep}`);
          },
        },
      });
      const { run, claim } = claimRunning(h.database, h.clock);
      h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
      const versionBefore = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID)?.version;
      await assert.rejects(
        h.execute(contextFor(run, claim)),
        new RegExp(`injected failure after ${step}`),
      );
      assertRolledBackAndParked(h, versionBefore);
      assert.equal(h.database.authority.timelineEvents.page({}).filter((row) => row.payload.kind === "operation-confirmed").length, 0);
    });
  }

  for (const step of SequencedWriteCommitStepSchema.options) {
    it(`rolls back everything when the outer bundle fails after ${step}`, async () => {
      const h = await harness({
        hooks: {
          afterSequencedStep(failedStep) {
            if (failedStep === step) throw new Error(`injected outer failure after ${failedStep}`);
          },
        },
      });
      const { run, claim } = claimRunning(h.database, h.clock);
      h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
      const versionBefore = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID)?.version;
      await assert.rejects(
        h.execute(contextFor(run, claim)),
        new RegExp(`injected outer failure after ${step}`),
      );
      assertRolledBackAndParked(h, versionBefore);
    });
  }
});

describe("inline recovery of this run's own attempting intent", () => {
  it("backfills committed from a validated present recovery probe without a second click", async () => {
    const h = await harness();
    const { run, claim } = claimRunning(h.database, h.clock);
    const own = attemptingIntentFixture(WRITE_FIXTURE_RUN_ID);
    assert.equal(fenceWriteFixture(h.database, own).state, "fenced");
    h.world.probeResults.push({ state: "present", proof: { transactionId: "T654321" } });

    const outcome = await h.execute(contextFor(run, claim));
    assert.deepEqual(outcome, {
      disposition: "committed",
      proofSource: "recovery-probe",
      output: { transactionId: "T654321" },
      proof: { transactionId: "T654321" },
    });
    assert.deepEqual(h.world.events, ["probe"], "recovery probes; it never prepares or clicks");
    assert.equal(intentByKey(h.database)?.status, "committed");
  });
});

describe("durable cancellation at a retained write fence", () => {
  it("lets the callback and write settlement finish before cancellation can terminalize", async () => {
    const h = await harness();
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
    let release = (): void => undefined;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let entered = (): void => undefined;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    h.world.afterCommitClickBeforeTaskSettlement = async () => { entered(); await pending; };
    let finished = false;
    const execution = h.execute(contextFor(run, claim)).finally(() => { finished = true; });
    await started;
    const service = testRunService(h.database, h.clock);
    const current = h.database.authority.runs.get(run.envelope.runId);
    assert.ok(current);
    const request = service.transition({ commandId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      runId: run.envelope.runId, expectedVersion: current.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: WRITE_FIXTURE_NOW } });
    assert.equal(request.state, "applied");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(finished, false);
    assert.equal(intentByKey(h.database)?.status, "attempting");
    assert.deepEqual(h.sessions.closeReasons(), []);
    assert.deepEqual(h.emitter.events().filter((event) => event.spanPath.includes("/commit#")).map((event) => event.t), ["span.started"]);
    release();
    await execution;
    assert.equal(intentByKey(h.database)?.status, "committed");
    const settled = h.database.authority.runs.get(run.envelope.runId);
    assert.ok(settled && settled.cancelRequested === true && settled.lifecycle.state === "running");
    assert.equal(service.terminalize({ kind: "cancelled", commandId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      runId: settled.envelope.runId, expectedVersion: settled.version, claim, endedAt: WRITE_FIXTURE_NOW },
    writeFixtureDescriptor).state, "applied");
    const cancelled = h.database.authority.runs.get(run.envelope.runId);
    assert.ok(cancelled?.lifecycle.state === "terminal" && cancelled.lifecycle.outcome === "cancelled");
  });
});
