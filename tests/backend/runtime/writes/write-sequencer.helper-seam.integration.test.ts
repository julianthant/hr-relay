import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { lifecycleCommandId } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { WriteSafetyAuthorityError } from "../../../../src/rules/write-safety/write-safety.js";
import { TaskError } from "../../../../src/workflow-kit/errors.js";
import {
  absentProbeEvidence, ambiguousProbeVerdict, unknownProbeVerdict, WRITE_FIXTURE_ITEM_ID, WRITE_FIXTURE_NODE_ID,
  WRITE_FIXTURE_NOW, WRITE_FIXTURE_WORKFLOW_ID, writeFixtureDescriptorAfterUnrelatedEdit, writeFixtureQueuedRun,
} from "../../../support/fixtures/write-sequencer-fixtures.js";
import { createWriteSequencerTestWorld } from "../../../support/helpers/backend/write-sequencer-world.js";

const { harness, claimRunning, contextFor, intentByKey, cleanup } = createWriteSequencerTestWorld();
afterEach(cleanup);

type Harness = Awaited<ReturnType<typeof harness>>;

const ownAbsence = absentProbeEvidence(WRITE_FIXTURE_NOW);
const foreignAbsence = { ...ownAbsence, evidence: { ...ownAbsence.evidence, idempotencyKeyDigest: "0".repeat(64) } };

function refusalCode(error: unknown): string {
  assert.ok(error instanceof WriteSafetyAuthorityError);
  return error.authorityReason.code;
}

function commitJournalFingerprint(h: Harness, runId: string): string {
  const intent = intentByKey(h.database);
  assert.ok(intent?.status === "committed");
  const finalVersion = h.database.authority.runs.get(runId)?.version ?? 0;
  for (let expectedVersion = finalVersion; expectedVersion > 0; expectedVersion -= 1) {
    const journal = h.database.authority.lifecycleJournal.getCommand(lifecycleCommandId("write-advance-running", {
      runId, expectedVersion, writeIntentId: intent.writeIntentId, generation: intent.generation }));
    if (journal !== undefined && "requestFingerprint" in journal) return journal.requestFingerprint;
  }
  throw new Error("committed write has no settlement journal");
}

describe("bounded task through the sequencer", () => {
  it("publishes a recorded probe batch at one instant before the probe's later throw", async () => {
    const h = await harness();
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
    h.world.probeThrowsAfterRecord = new Error("later probe failure");

    await assert.rejects(h.execute(contextFor(run, claim)), (error: unknown) =>
      refusalCode(error) === "prewrite-probe-exception" && error instanceof Error && error.cause === h.world.probeThrowsAfterRecord);

    const observed = h.emitter.events().filter(event => event.t === "data.observed");
    assert.equal(observed.length, 1, "one recordData call is one published batch");
    const [batch] = observed;
    assert.ok(batch?.t === "data.observed");
    assert.equal(batch.ts, batch.observedAt);
    assert.deepEqual(batch.points.map(point => point.field), ["state", "eid", "secretCanary"]);
    assert.equal(batch.observedAt, h.clock.now().toISOString(), "one recordData call owns one instant");
    assert.equal(intentByKey(h.database), undefined);
  });

  it("aborts a probe that outlives the immutable task deadline and refuses before the fence", async () => {
    const h = await harness();
    const { run, claim } = claimRunning(h.database, h.clock);
    let releaseProbe = (): void => undefined;
    h.world.probeWait = new Promise<void>(resolve => { releaseProbe = resolve; });
    h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));

    const execution = h.execute(contextFor(run, claim));
    while (!h.world.events.includes("probe")) await new Promise(resolve => setImmediate(resolve));
    const [deadline] = h.scheduler.pending();
    assert.ok(deadline);
    assert.equal(deadline.deadlineMonotonicMs, h.clock.monotonicMs() + 60_000);
    deadline.fire();

    await assert.rejects(execution, (error: unknown) => refusalCode(error) === "prewrite-probe-exception"
      && error instanceof Error && error.cause instanceof Error
      && /exceeded its immutable 60000ms task deadline/u.test(error.cause.message));
    releaseProbe();
    assert.equal(intentByKey(h.database), undefined);
    assert.equal(h.world.events.includes("prepare"), false);
  });
});

describe("idempotency probe verdicts through the sequencer", () => {
  it.each([
    ["present", { state: "present", proof: { transactionId: "T654321" } }],
    ["absent", absentProbeEvidence(WRITE_FIXTURE_NOW)],
  ] as const)("refuses a %s verdict when the probe's required capture fails", async (_state, verdict) => {
    const h = await harness({ captureFailure: "probe" });
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(verdict);

    await assert.rejects(h.execute(contextFor(run, claim)), (error: unknown) =>
      refusalCode(error) === "prewrite-probe-exception" && error instanceof Error
      && error.cause instanceof TaskError && error.cause.code === "BROWSER_SCREENSHOT_CAPTURE_FAILED"
      && error.cause.cause instanceof Error && error.cause.cause.message === "synthetic capture failure");
    assert.deepEqual(h.world.events, ["probe", "capture:step"]);
    assert.equal(intentByKey(h.database), undefined);
  });

  it("settles a present verdict with the probe's own proof and never clicks", async () => {
    const h = await harness();
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push({ state: "present", proof: { transactionId: "T654321" } });

    const outcome = await h.execute(contextFor(run, claim));
    assert.deepEqual(outcome, { disposition: "already-present", proofSource: "live-probe",
      output: { transactionId: "T654321" }, proof: { transactionId: "T654321" } });
    assert.deepEqual(h.world.events, ["probe"]);
  });

  it("goes on to fence and click only on an absent verdict for the run's own key", async () => {
    const h = await harness();
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));

    const outcome = await h.execute(contextFor(run, claim));
    assert.deepEqual(outcome, { disposition: "committed", proofSource: "normal-output",
      output: { transactionId: "T123456" }, proof: { transactionId: "T123456" } });
    assert.ok(h.world.events.includes("commit-click:ucpath.write-fixture.save-submit"));
    assert.equal(intentByKey(h.database)?.status, "committed");
  });

  it.each([
    ["ambiguous", ambiguousProbeVerdict(WRITE_FIXTURE_NOW), "prewrite-probe-ambiguous"],
    ["unknown", unknownProbeVerdict(WRITE_FIXTURE_NOW), "prewrite-probe-unknown"],
    ["foreign absent", foreignAbsence, "prewrite-probe-foreign-absence"],
  ] as const)("refuses a %s verdict before the fence", async (_state, verdict, code) => {
    const h = await harness();
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(verdict);

    await assert.rejects(h.execute(contextFor(run, claim)), (error: unknown) => refusalCode(error) === code);
    assert.deepEqual(h.world.events, ["probe"]);
    assert.equal(intentByKey(h.database), undefined);
  });

  it("refuses a probe output that is not a probe verdict", async () => {
    const h = await harness();
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push({ state: "present", proof: { transactionId: "not-a-transaction" } });

    await assert.rejects(h.execute(contextFor(run, claim)), (error: unknown) => refusalCode(error) === "prewrite-probe-exception");
    assert.equal(intentByKey(h.database), undefined);
  });
});

describe("commit and committed settlement through the sequencer", () => {
  it("binds the settlement journal to ordinary proof but not to protected proof bytes", async () => {
    const settle = async (documentNumber: string, transactionId: string) => {
      const h = await harness();
      const queued = RunRecordSchema.parse(writeFixtureQueuedRun());
      const { run, claim } = claimRunning(h.database, h.clock, { ...queued,
        input: { ...queued.input, raw: { ...queued.input.raw as object, documentNumber }, parsed: { ...queued.input.parsed,
          value: { ...queued.input.parsed.value as object, documentNumber },
          protectedBindings: [{ kind: "test-data-local", name: "separationsKualiFinalizationCanaryDocumentNumber",
            inputPath: "documentNumber", sourceId: "10000000-0000-4000-8000-000000000001" }] } } });
      h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
      h.world.commitOutput = { transactionId, documentNumber };
      await h.execute(contextFor(run, claim));
      return commitJournalFingerprint(h, run.envelope.runId);
    };
    assert.equal(await settle("12345678", "T123456"), await settle("87654321", "T123456"));
    assert.notEqual(await settle("12345678", "T123456"), await settle("12345678", "T234567"));
  });

  it("writes the intent, checkpoint and run transition together", async () => {
    const h = await harness();
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
    h.world.onCommitClick = () => h.clock.advanceWall(60_000);

    await h.execute(contextFor(run, claim));
    const intent = intentByKey(h.database);
    assert.ok(intent?.status === "committed");
    assert.deepEqual(intent.completionProof.value, { transactionId: "T123456" });
    const checkpoint = h.database.authority.runCheckpoints.latest(WRITE_FIXTURE_WORKFLOW_ID, WRITE_FIXTURE_ITEM_ID, WRITE_FIXTURE_NODE_ID);
    assert.ok(checkpoint);
    assert.equal(checkpoint.claimGeneration, claim.claimGeneration);
    assert.equal(checkpoint.writtenAt, intent.confirmedAt);
    assert.deepEqual(checkpoint.output.value, { disposition: "committed", proofSource: "normal-output",
      proof: { schemaHash: intent.completionProof.schemaHash, value: { transactionId: "T123456" } },
      output: { schemaHash: (checkpoint.output.value as { output: { schemaHash: string } }).output.schemaHash, value: { transactionId: "T123456" } },
      confirmedAt: intent.confirmedAt });
    const settled = h.database.authority.runs.get(run.envelope.runId);
    assert.ok(settled?.lifecycle.state === "running");
    assert.notEqual(intent.confirmedAt, settled.lifecycle.claimedAt);
    assert.equal(settled.lifecycle.heartbeatAt, intent.confirmedAt);
  });

  it("replays a settled node without writes and refuses its replay across drift", async () => {
    const h = await harness();
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
    const first = await h.execute(contextFor(run, claim));
    const settled = h.database.authority.runs.get(run.envelope.runId);
    assert.ok(settled);
    const generation = h.database.getMeta().authorityGeneration;
    h.world.events.length = 0;

    assert.deepEqual(await h.execute(contextFor(settled, claim)), first);
    assert.deepEqual(h.world.events, []);
    assert.equal(h.database.getMeta().authorityGeneration, generation);
    assert.deepEqual(h.database.authority.runs.get(run.envelope.runId), settled);

    await assert.rejects(h.execute(contextFor(settled, claim, writeFixtureDescriptorAfterUnrelatedEdit)), /drifted descriptor\/impl/u);
    assert.deepEqual(h.world.events, []);
    assert.equal(h.database.getMeta().authorityGeneration, generation);
    assert.deepEqual(h.database.authority.runs.get(run.envelope.runId), settled);
  });

  it("parks instead of settling when the run is no longer held by the exact running claim", async () => {
    const h = await harness();
    const { run, claim } = claimRunning(h.database, h.clock);
    h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
    assert.ok(run.lifecycle.state === "running");
    const stale = RunRecordSchema.parse({ ...run, lifecycle: { ...run.lifecycle, claimedAt: "2026-01-01T00:00:00.000Z" } });

    await assert.rejects(h.execute(contextFor(stale, claim)), /settlement did not commit: beat ⑦ requires the exact running claim holder/u);
    assert.ok(h.world.events.includes("commit-click:ucpath.write-fixture.save-submit"));
    const intent = intentByKey(h.database);
    assert.ok(intent?.status === "parked");
    assert.equal(intent.parkedCode, "unknown");
    assert.equal(h.database.authority.runCheckpoints.latest(WRITE_FIXTURE_WORKFLOW_ID, WRITE_FIXTURE_ITEM_ID, WRITE_FIXTURE_NODE_ID), undefined);
    assert.equal(h.database.authority.runs.get(run.envelope.runId)?.lifecycle.state, "parked-write");
  });
});
