import assert from "node:assert/strict";
import { it } from "vitest";
import { ZodError } from "zod";
import { emptySweepAfterCorrection } from "../../../../src/backend/runtime/writes/empty-sweep-preview.js";
import { SourceBoundRunSchema } from "../../../../src/models/run/rerun.js";
import { ucpathPendingTransactionSetDigest } from "../../../../src/models/systems/ucpath/delete-pending-terminations.js";
import { FailureRecordSchema } from "../../../../src/models/trust/failure.js";
import { UcpathTransactionRowSchema } from "../../../../src/models/ui/ucpath-smart-hr-termination.js";
import { failureRecordOf, runRecordOf, uuidOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { COMPOSITION_EID, COMPOSITION_NOW, COMPOSITION_UCPATH_NAME, compositionPendingSet } from "../../../support/helpers/separations-composition-data.js";
import { personLookupDescriptor, separationsDescriptor } from "../../../support/helpers/registered-workflows.js";

const failure = FailureRecordSchema.parse({
  ...failureRecordOf({ seed: 1, workflow: "separations", code: "EMPLOYEE_NOT_FOUND" }),
  nodeId: "job-summary", taskId: "ucpath/read-job-summary",
});
const prior = runRecordOf({ seed: 1, workflow: "separations", dryRun: true, lifecycle: {
  state: "terminal", outcome: "failed", endedAt: COMPOSITION_NOW, failureId: failure.failureId, errorSummary: failure.summary,
} });
const authority = { runs: { get: () => prior }, failures: { get: () => failure } };
const source = { runId: failure.runId, expectedVersion: prior.version, intent: "rerun", selectedStepKeys: ["identity-check"] };
const correction = { failureId: failure.failureId, inputField: "operatorEmployeeId" };
const target = { emplId: COMPOSITION_EID, expectedName: COMPOSITION_UCPATH_NAME, observedSet: compositionPendingSet([]) };
const proof = {
  kind: "ucpath-pending-terminations-clear", version: 2, emplId: COMPOSITION_EID, scannedRowCount: 0,
  selectedTransactionIds: "none", protectedTransactionIds: "none", setDigest: ucpathPendingTransactionSetDigest(target.observedSet),
  source: "ss-smart-hr-detail-read", observedAt: COMPOSITION_NOW,
};
const preview = {
  nodeId: "clear-pending", taskId: "ucpath/delete-pending-terminations", commitInput: target, proof, hasDurable: false,
  descriptor: separationsDescriptor, workflow: "separations", input: { operatorEmployeeId: COMPOSITION_EID },
  binding: SourceBoundRunSchema.parse({ source: { ...source, failureCorrection: correction },
    warnings: [], warningDigest: "a".repeat(64), confirmationCommandId: uuidOf(4) }),
};

it("recognizes only a proven empty sweep after the failed job lookup", () => {
  assert.equal(emptySweepAfterCorrection(preview, authority), true);
});

it.each([
  ["ordinary repeat", { source }],
  ["document correction", { source: { ...source, failureCorrection: { ...correction, inputField: "documentNumber" } } }],
  ["gate correction", { source: { ...source, gateCorrection: { gateId: "identity-approval", inputField: "operatorEmployeeId" } } }],
  ["foreign failure", { source: { ...source, failureCorrection: { ...correction, failureId: uuidOf(9) } } }],
  ["stale source", { source: { ...source, expectedVersion: prior.version + 1, failureCorrection: correction } }],
  ["warning", { warnings: [{ nodeId: preview.nodeId, taskId: preview.taskId, system: "ucpath",
    writeIntentId: uuidOf(5), businessKeyDigest: "b".repeat(64), evidenceDigest: "c".repeat(64) }] }],
] as const)("retains repeat consent for %s", (_, change) => {
  const binding = SourceBoundRunSchema.parse({ ...preview.binding, ...change });
  assert.equal(emptySweepAfterCorrection({ ...preview, binding }, authority), false);
});

it.each([
  ["durable intent", { hasDurable: true }],
  ["other descriptor", { descriptor: personLookupDescriptor }],
  ["other workflow", { workflow: "other" }],
  ["other transaction", { nodeId: "other" }],
  ["other task", { taskId: "ucpath/other" }],
  ["foreign corrected EID", { input: { operatorEmployeeId: "10800001" } }],
  ["foreign proof EID", { proof: { ...proof, emplId: "10800001" } }],
  ["foreign digest", { proof: { ...proof, setDigest: "d".repeat(64) } }],
  ["selected ID", { proof: { ...proof, selectedTransactionIds: "T123456" } }],
  ["protected ID", { proof: { ...proof, protectedTransactionIds: "T123456" } }],
  ["nonzero scan", { proof: { ...proof, scannedRowCount: 1 } }],
] as const)("requires repeat review for %s", (_, change) => {
  assert.equal(emptySweepAfterCorrection({ ...preview, ...change }, authority), false);
});

it.each([
  ["foreign retained workflow", {
    descriptor: separationsDescriptor, workflow: "separations", retained: "person-lookup", dryRun: true,
  }],
  ["foreign workflow on both runs", {
    descriptor: personLookupDescriptor, workflow: "person-lookup", retained: "person-lookup", dryRun: true,
  }],
  ["live source", {
    descriptor: separationsDescriptor, workflow: "separations", retained: "separations", dryRun: false,
  }],
] as const)("requires repeat consent for a %s", (_, { descriptor, workflow, retained, dryRun }) => {
  const run = runRecordOf({ seed: 1, workflow: retained, dryRun, lifecycle: prior.lifecycle });
  const evidence = FailureRecordSchema.parse({ ...failure, workflowId: retained });
  assert.equal(emptySweepAfterCorrection({ ...preview, descriptor, workflow }, {
    runs: { get: () => run }, failures: { get: () => evidence },
  }), false);
});

it.each([{ workflowId: "person-lookup" }, { taskId: "ucpath/other" }, { nodeId: "other" }, { code: "DOCUMENT_NOT_FOUND" }, { runId: uuidOf(8) }, { writeState: "prepared" }])(
  "rejects unrelated job lookup evidence %j", change => {
    const get = () => FailureRecordSchema.parse({ ...failure, ...change });
    assert.equal(emptySweepAfterCorrection(preview, { ...authority, failures: { get } }), false);
  },
);

it.each(["TER", "HIR"])("rejects a nonempty %s set even with its exact digest", action => {
  const observedSet = compositionPendingSet([UcpathTransactionRowSchema.parse({
    transactionId: "T123456", emplId: COMPOSITION_EID, action, approvalStatus: "Pending",
    startDate: "06/15/2026", displayedName: COMPOSITION_UCPATH_NAME,
  })]);
  assert.equal(emptySweepAfterCorrection({ ...preview, commitInput: { ...target, observedSet },
    proof: { ...proof, setDigest: ucpathPendingTransactionSetDigest(observedSet) } }, authority), false);
});

it("refuses malformed settlement proof", () => {
  assert.throws(() => emptySweepAfterCorrection({ ...preview, proof: { ...proof, version: 1 } }, authority), ZodError);
});
