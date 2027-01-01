import assert from "node:assert/strict";
import { z } from "zod";
import { afterEach, it } from "vitest";
import { WriteParkedError } from "../../../../src/backend/runtime/writes/write-sequencer.js";
import { absentProbeEvidence, WRITE_FIXTURE_NOW } from "../../../support/fixtures/write-sequencer-contracts.js";
import { writeFixtureSaveDescriptor } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { createWriteSequencerTestWorld } from "../../../support/helpers/backend/write-sequencer-world.js";

import { UcpathSaveEmergencyContact } from "../../../../src/models/systems/ucpath/save-emergency-contact.js";
import { UcpathPendingSweepSettlementProofSchema } from "../../../../src/models/ui/ucpath-smart-hr-termination.js";
import { buildFinalizationComments } from "../../../../src/rules/separations/separation-dates.js";
import { ucpathTerminationIdempotencyKey } from "../../../../src/models/systems/ucpath/create-termination.js";
import { ucpathPendingSweepIdempotencyKey } from "../../../../src/models/systems/ucpath/delete-pending-terminations.js";
import { kualiFinalizationIdempotencyKey } from "../../../../src/models/systems/kuali/save-separation-finalization.js";
import {
  compositionHarness, compositionClaimRunning, compositionContext, SWEEP_NODE, TERMINATION_NODE, FINALIZE_NODE,
  COMPOSITION_EID, COMPOSITION_UCPATH_NAME, COMPOSITION_OTHER_EID, COMPOSITION_DOCUMENT,
  COMPOSITION_SCOPE_OUTPUTS, TERMINATION_IDEMPOTENCY_KEY, FINALIZATION_IDEMPOTENCY_KEY,
} from "../../../support/helpers/separations-composition-fixtures.js";
import {
  COMPOSITION_VARIABLES, COMPOSITION_EXISTING_COMMENTS, COMPOSITION_AS_OF_DATE,
  COMPOSITION_TIMEKEEPER_INITIALS, SWEEP_IDEMPOTENCY_KEY,
} from "../../../support/helpers/separations-composition-data.js";
import { createDeterministicUcpathDriverRow } from "../../../support/helpers/ucpath-pending-row-fixtures.js";

const { harness, claimRunning, contextFor, intentByKey, cleanup } = createWriteSequencerTestWorld();
afterEach(cleanup);

it("parks after one click when the verifier finds a different receipt from the callback", async () => {
  const h = await harness();
  const { run, claim } = claimRunning(h.database, h.clock);
  h.world.probeResults.push(absentProbeEvidence(WRITE_FIXTURE_NOW));
  h.world.commitOutput = { transactionId: "T123456" };
  h.world.verifyResults.push({ state: "present", proof: { transactionId: "T222222" } });

  await assert.rejects(h.execute(contextFor(run, claim, writeFixtureSaveDescriptor)),
    (error: unknown) => error instanceof WriteParkedError && error.parkCode === "unknown");
  assert.equal(h.world.events.filter(event => event.startsWith("commit-click:")).length, 1);
  assert.ok(h.world.events.includes("verify"));
  assert.equal(intentByKey(h.database)?.status, "parked");
  assert.equal(h.database.authority.runs.get(run.envelope.runId)?.lifecycle.state, "parked-write");
  assert.deepEqual(h.database.authority.runCheckpoints.listByItem(run.envelope.workflow, run.envelope.itemId), []);
  assert.ok(!h.database.authority.timelineEvents.page({ runId: run.envelope.runId })
    .some(row => row.payload.kind === "operation-confirmed"));
});

it("publishes the verifier's later observation of the same cleared pending set", async () => {
  const pending = createDeterministicUcpathDriverRow(COMPOSITION_EID).transactionRow({ displayedName: COMPOSITION_UCPATH_NAME });
  const rows = [pending];
  const h = await compositionHarness({ rows, employmentRecords: rows.map(row => ({
    transactionId: row.transactionId, emplRecord: "0", positionNumber: "40012345",
  })) });
  try {
    h.ucpath.hypotheticalPendingGridIds = [pending.transactionId];
    const { run, claim } = compositionClaimRunning(h.database, h.clock);
    const now = h.clock.now.bind(h.clock);
    const scans: string[] = [];
    h.clock.now = () => {
      if (h.ucpath.events.filter(event => event === "scan").length > scans.length) {
        h.clock.advanceWall(1);
        scans.push(now().toISOString());
      }
      return now();
    };
    const context = compositionContext(run, claim, SWEEP_NODE, { pendingRows: rows });
    const result = await h.bound(() => h.sequencer.executeTransaction(context));
    const outcome = z.object({ disposition: z.literal("committed"), proof: UcpathPendingSweepSettlementProofSchema,
      output: z.object({ cleared: UcpathPendingSweepSettlementProofSchema }) }).parse(result);
    assert.ok(scans.length >= 2);
    assert.notEqual(scans.at(-1), scans.at(-2));
    assert.equal(outcome.proof.observedAt, scans.at(-1));
    assert.deepEqual(outcome.output.cleared, outcome.proof);
  } finally { await h.dispose(); }
});

it("derives separation comments, dates and all three keys from the staged facts", () => {
  const { dates, receipt, employment } = COMPOSITION_SCOPE_OUTPUTS;
  const termination = COMPOSITION_SCOPE_OUTPUTS["termination-type"];
  assert.equal(COMPOSITION_VARIABLES.lastDayWorked, dates.lastDayWorked);
  assert.equal(COMPOSITION_VARIABLES.separationDate, dates.separationDate);
  assert.equal(COMPOSITION_VARIABLES.terminationEffectiveDate, dates.terminationEffectiveDate);
  assert.equal(COMPOSITION_VARIABLES.timekeeperComments, buildFinalizationComments({
    existingComments: COMPOSITION_EXISTING_COMMENTS, dateChangeComments: dates.dateChangeComments,
    documentNumber: COMPOSITION_DOCUMENT, transactionNumber: receipt.transactionNumber,
    initials: COMPOSITION_TIMEKEEPER_INITIALS, asOfDate: COMPOSITION_AS_OF_DATE,
  }));
  assert.equal(SWEEP_IDEMPOTENCY_KEY, ucpathPendingSweepIdempotencyKey({
    emplId: receipt.emplId, expectedName: receipt.displayedName, observedSet: COMPOSITION_SCOPE_OUTPUTS["pending-set"],
  }));
  assert.equal(TERMINATION_IDEMPOTENCY_KEY, ucpathTerminationIdempotencyKey({
    emplId: receipt.emplId, expectedName: receipt.displayedName, emplRecord: employment.emplRecord,
    effectiveDate: dates.terminationEffectiveDate, lastDateWorked: dates.lastDayWorked,
    template: termination.template, reasonCode: termination.reasonCode, initiatorComments: dates.terminationComments,
  }));
  assert.equal(FINALIZATION_IDEMPOTENCY_KEY, kualiFinalizationIdempotencyKey({
    documentNumber: COMPOSITION_DOCUMENT, variables: { transactionNumber: receipt.transactionNumber },
  }));
});

it("matches the staged name across case and repeated spaces", async () => {
  const h = await compositionHarness({ ucpathNameAfterStage: "  deterministic   PERSON " });
  try {
    const { run, claim } = compositionClaimRunning(h.database, h.clock, undefined, TERMINATION_NODE);
    await h.bound(() => h.sequencer.executeTransaction(compositionContext(run, claim, TERMINATION_NODE)));
    assert.equal(h.database.authority.writeIntents.findByPermanentKey("ucpath", TERMINATION_IDEMPOTENCY_KEY)?.status, "committed");
  } finally { await h.dispose(); }
});

it.each([
  [TERMINATION_NODE, { ucpathNameAfterStage: "Somebody Else" }, "ucpath", "stage:"],
  [FINALIZE_NODE, { kualiEidAfterStage: COMPOSITION_OTHER_EID }, "kuali", "stage-finalization:"],
] as const)("rejects a different person after staging %s", async (node, options, system, stage) => {
  const h = await compositionHarness(options);
  try {
    const { run, claim } = compositionClaimRunning(h.database, h.clock, undefined, node);
    await assert.rejects(h.bound(() => h.sequencer.executeTransaction(compositionContext(run, claim, node))), /subject mismatch/u);
    const events = h[system].events;
    const staged = events.findIndex(event => event.startsWith(stage));
    assert.ok(staged >= 0);
    assert.ok(events.slice(staged + 1).some(event => event.startsWith("read:")));
    assert.equal(events.some(event => event.startsWith("commit:")), false);
  } finally { await h.dispose(); }
});

it("identifies the same emergency contact effect across persisted reads and distinguishes a changed effect", () => {
  const { effectIdentity } = UcpathSaveEmergencyContact.writeSafety.completion;
  assert.ok(effectIdentity);
  const { proof } = UcpathSaveEmergencyContact.example;
  const later = UcpathSaveEmergencyContact.writeSafety.completion.proofSchema.parse({ ...proof,
    contacts: { ...proof.contacts, observedAt: "2026-11-01T12:01:00.000Z" } });
  const effect = { ...proof.effect, name: "Different Synthetic Contact" };
  const changed = UcpathSaveEmergencyContact.writeSafety.completion.proofSchema.parse({ ...later, effect,
    contacts: { ...later.contacts, rows: [{ kind: "contact", rowIndex: 0, effect }] } });
  assert.deepEqual(effectIdentity(later), effectIdentity(proof));
  assert.notDeepEqual(effectIdentity(changed), effectIdentity(proof));
});
