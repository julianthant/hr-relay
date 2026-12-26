import { buildFinalizationComments } from "../../../src/rules/separations/separation-dates.js";
import { ucpathPendingSweepIdempotencyKey } from "../../../src/models/systems/ucpath/delete-pending-terminations.js";
import { ucpathTerminationIdempotencyKey } from "../../../src/models/systems/ucpath/create-termination.js";
import { kualiFinalizationIdempotencyKey } from "../../../src/models/systems/kuali/save-separation-finalization.js";
import { UcpathPendingSweepTargetSchema, UcpathTerminationTargetSchema } from "../../../src/models/ui/ucpath-smart-hr-termination.js";
import { KualiFinalizationTargetSchema } from "../../../src/models/ui/kuali-separation-finalization.js";
import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { SeparationsVerifyTerminationReceipt } from "../../../src/models/workflows/separations/verify-termination-receipt.js";
import { descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";
import { verifyTerminationReceiptTask } from "../../../src/workflows/separations/tasks/verify-termination-receipt.js";
import { createSeparationTaskFixtures } from "../../support/helpers/separation-task-fixtures.js";
import { separationsDescriptor } from "../../support/helpers/registered-workflows.js";
import {
  COMPOSITION_FINALIZATION_FIELDS, COMPOSITION_RECEIPT, COMPOSITION_OTHER_EID, COMPOSITION_RUN_INPUT, COMPOSITION_SEPARATION_DATE,
  COMPOSITION_LAST_DAY_WORKED, FINALIZATION_IDEMPOTENCY_KEY, TERMINATION_IDEMPOTENCY_KEY, SWEEP_NODE, FINALIZE_NODE,
  compositionNode, compositionPendingSet, COMPOSITION_EFFECTIVE_DATE, COMPOSITION_EID, COMPOSITION_SCOPE_OUTPUTS, COMPOSITION_UCPATH_NAME, TERMINATION_NODE,
  compositionClaimRunning, compositionContext, compositionHarness, compositionQueuedRun, type CompositionHarness,
} from "../../support/helpers/separations-composition-fixtures.js";

const worlds: CompositionHarness[] = [];
afterEach(async () => { for (const world of worlds.splice(0)) await world.dispose(); });

it("refuses to submit when the selected record has no independent position", async () => {
  const h = await compositionHarness({});
  worlds.push(h);
  const { run, claim } = compositionClaimRunning(h.database, h.clock, compositionQueuedRun(), TERMINATION_NODE);
  const context = compositionContext(run, claim, TERMINATION_NODE);
  const employment = { ...COMPOSITION_SCOPE_OUTPUTS.employment };
  Reflect.deleteProperty(employment, "positionNumber");
  const scope = { ...context.scope, outputs: { ...context.scope.outputs, employment } };
  await assert.rejects(h.bound(() => h.sequencer.executeTransaction({ ...context, scope })), /position/iu);
  assert.equal(h.ucpath.events.some(event => event.startsWith("stage:") || event.startsWith("commit:")), false);
});

it("an already filed termination ends already present through the step's own probe, staging and submitting nothing, and the receipt node records it", async () => {
  const filed = { transactionId: "T009000002", emplId: COMPOSITION_EID, action: "TER", approvalStatus: "Approved" as const,
    startDate: COMPOSITION_EFFECTIVE_DATE, displayedName: COMPOSITION_UCPATH_NAME };
  const h = await compositionHarness({
    rows: [filed],
    employmentRecords: [{ transactionId: filed.transactionId, emplRecord: COMPOSITION_SCOPE_OUTPUTS.employment.emplRecord,
      positionNumber: "40012345", comments: COMPOSITION_SCOPE_OUTPUTS.dates.terminationComments, initiatorComments: COMPOSITION_SCOPE_OUTPUTS.dates.terminationComments }],
  });
  worlds.push(h);
  const { run, claim } = compositionClaimRunning(h.database, h.clock, compositionQueuedRun(), TERMINATION_NODE);
  const outcome = await h.bound(() => h.sequencer.executeTransaction(compositionContext(run, claim, TERMINATION_NODE)));
  assert.equal(Reflect.get(outcome as object, "disposition"), "already-present");
  assert.equal(h.ucpath.events.some(event => event.startsWith("stage:") || event.startsWith("commit:")), false);
  assert.equal(h.ucpath.rows.length, 1);
  const output = Reflect.get(outcome as object, "output") as { receipt: { transactionId: string } };
  assert.equal(output.receipt.transactionId, filed.transactionId);
  const receiptNode = descriptorRuntimeNodes(separationsDescriptor).find(node => String(node.id) === "receipt");
  assert.ok(receiptNode?.kind === "task");
  const scope = { input: {}, outputs: { ...COMPOSITION_SCOPE_OUTPUTS, "file-termination": outcome } } as unknown as Parameters<typeof receiptNode.bind>[0];
  const receiptInput = SeparationsVerifyTerminationReceipt.input.parse(receiptNode.bind(scope));
  assert.equal(receiptInput.disposition, "already-present");
  const { ctx } = createSeparationTaskFixtures().taskContext();
  const receipt = await verifyTerminationReceiptTask.impl.run({ input: receiptInput, ctx });
  assert.equal(receipt.disposition, "already-present");
  assert.equal(receipt.transactionNumber, filed.transactionId);
  assert.equal(receipt.emplId, COMPOSITION_EID);
  assert.equal(receipt.effectiveDate, COMPOSITION_EFFECTIVE_DATE);
});

it("rebuilds finalization comments from the reconciled scope", () => {
  const { dates, plan } = COMPOSITION_SCOPE_OUTPUTS;
  const { documentNumber, timekeeperInitials } = COMPOSITION_RUN_INPUT;
  assert.equal(COMPOSITION_FINALIZATION_FIELDS.timekeeperComments, buildFinalizationComments({
    existingComments: "", dateChangeComments: dates.dateChangeComments, documentNumber,
    transactionNumber: COMPOSITION_RECEIPT, initials: timekeeperInitials, asOfDate: plan.asOfDate,
  }));
});

it("keeps both systems on the reconciled dates", () => {
  const { dates } = COMPOSITION_SCOPE_OUTPUTS;
  for (const fields of [dates, COMPOSITION_FINALIZATION_FIELDS]) {
    assert.equal(fields.lastDayWorked, COMPOSITION_LAST_DAY_WORKED);
    assert.equal(fields.separationDate, COMPOSITION_SEPARATION_DATE);
    assert.equal(fields.terminationEffectiveDate, COMPOSITION_EFFECTIVE_DATE);
  }
  assert.notEqual(dates.separationDate, dates.kualiSeparationDate);
});

it("derives the three natural keys from commit bindings", () => {
  const observedSet = compositionPendingSet([]);
  const scope = { input: { ...COMPOSITION_RUN_INPUT }, outputs: { ...COMPOSITION_SCOPE_OUTPUTS, "pending-set": observedSet } };
  const bind = (id: string) => compositionNode(id).commit.bind(scope);
  const sweep = UcpathPendingSweepTargetSchema.parse(bind(SWEEP_NODE));
  assert.equal(ucpathPendingSweepIdempotencyKey(sweep), ucpathPendingSweepIdempotencyKey({
    emplId: COMPOSITION_EID, expectedName: COMPOSITION_UCPATH_NAME, observedSet,
  }));
  assert.equal(ucpathTerminationIdempotencyKey(UcpathTerminationTargetSchema.parse(bind(TERMINATION_NODE))), TERMINATION_IDEMPOTENCY_KEY);
  assert.equal(kualiFinalizationIdempotencyKey(KualiFinalizationTargetSchema.parse(bind(FINALIZE_NODE))), FINALIZATION_IDEMPOTENCY_KEY);
});

async function refuseChangedSubject(node: string, options: Parameters<typeof compositionHarness>[0]) {
  const h = await compositionHarness(options);
  worlds.push(h);
  const { run, claim } = compositionClaimRunning(h.database, h.clock, compositionQueuedRun(), node);
  await assert.rejects(h.bound(() => h.sequencer.executeTransaction(compositionContext(run, claim, node))), /subject mismatch/u);
  assert.deepEqual(h.database.authority.writeIntents.listByRun(run.envelope.runId), []);
  assert.equal([...h.ucpath.events, ...h.kuali.events].some(event => event.startsWith("commit")), false);
  return h;
}

it("refuses a changed Page B name before fencing", async () => {
  const h = await refuseChangedSubject(TERMINATION_NODE, { ucpathNameAfterStage: "Different Person" });
  assert.equal(h.ucpath.staged?.expectedName, COMPOSITION_UCPATH_NAME);
  assert.deepEqual(h.ucpath.rows, []);
});

it("reads the Page B mismatch after staging", async () => {
  const { ucpath } = await refuseChangedSubject(TERMINATION_NODE, { ucpathNameAfterStage: "Different Person" });
  const staged = ucpath.events.indexOf(`stage:${COMPOSITION_EFFECTIVE_DATE}`);
  assert.ok(staged >= 0);
  assert.ok(ucpath.events.indexOf("read:ucpath.smart-hr.displayed-person-name", staged + 1) > staged);
});

it("reads the Kuali mismatch after staging", async () => {
  const { kuali } = await refuseChangedSubject(FINALIZE_NODE, { kualiEidAfterStage: COMPOSITION_OTHER_EID });
  const staged = kuali.events.indexOf(`stage-finalization:${COMPOSITION_RECEIPT}`);
  assert.ok(staged >= 0);
  assert.ok(kuali.events.indexOf("read:kuali.rrss-document.displayed-eid", staged + 1) > staged);
});
