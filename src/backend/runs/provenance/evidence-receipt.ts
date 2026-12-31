import { RunEvidenceReceiptSchema, type RunEvidenceReceipt } from "../../../models/trust/evidence.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { assertRetainedReceiptDependencies, evaluateReceiptRederivation, type ReceiptBindingCheckResult } from "../../runtime/writes/receipt-derivation-binding.js";
import { LATEST_RECEIPT_COMPOSITION, ReceiptWriteCompletionAuthorityUnavailableError, ensureReceiptFromStore, type EnsureReceiptOutcome,
  type EvidenceReceiptStore, type ReceiptBuildInput, type ReceiptComposition, type ReceiptWriteEvidence } from "./receipt-persistence.js";
import { protectReceiptFact, protectReceiptAction, receiptVerdict, assertEvidenceRefsResolve, receiptContext, type ReceiptContext } from "./receipt-entries.js";
import { admitReceipt } from "./receipt-admission.js";
import { deriveActionWriteProof } from "./receipt-write-proof.js";
import { walkNodes } from "./receipt-nodes.js";
import { completeOutputs } from "./receipt-output.js";
import { checkHistoricalReceipt } from "./receipt-history.js";

export type { EnsureReceiptOutcome, EvidenceReceiptStore, ReceiptBuildInput, ReceiptWriteEvidence };
export { ReceiptWriteCompletionAuthorityUnavailableError };

export { assertEvidenceRefsResolve, deriveActionWriteProof };

export function deriveRunEvidenceReceipt(
  input: ReceiptBuildInput,
  composition: ReceiptComposition = LATEST_RECEIPT_COMPOSITION,
): ReturnType<typeof deriveReceipt> {
  return deriveReceipt(input, composition);
}

function deriveReceipt(
  input: ReceiptBuildInput,
  composition: ReceiptComposition,
  retained?: RunEvidenceReceipt,
): Readonly<{
  receipt: RunEvidenceReceipt;
  checks: readonly ReceiptBindingCheckResult[];
}> {
  const context = receiptContext(admitReceipt(input, composition, retained));
  const { binding, bindingInput, result, run, receiptId, inputFacts, checkpoints, protect, admittedGateResults, writes, failure, omittedSteps } = context;
  if (binding.state === "incompatible" && retained !== undefined) {
    assertRetainedReceiptDependencies(bindingInput, result);
    checkHistoricalReceipt({ receipt: retained, run, result, receiptId, inputFacts, checkpoints, protect,
      gates: admittedGateResults, writes, failure, omittedSteps, readConfirmedWrite: input.readConfirmedWrite, readReusedWrite: input.readReusedWrite });
    return { receipt: retained, checks: binding.checks };
  }
  const walk = walkNodes(context);
  completeOutputs(walk);
  return finishReceipt(context);
}

function finishReceipt(context: ReceiptContext) {
  const { lifecycle, inputFacts, observations, outputs, verification, warnings, composition, receiptId, envelope,
    generatedAt, failure, protect, decisions, actions, reuse, retained, run, descriptor, binding } = context;
  const { confidence, result: receiptResult } = receiptVerdict(lifecycle.outcome, {
    input: inputFacts, observations, output: outputs, verification, warnings, actions,
  });
  const receiptData = {
    composition,
    receiptId,
    runId: envelope.runId,
    traceId: envelope.traceId,
    workflowId: envelope.workflow,
    attempt: envelope.attempt,
    generatedAt,

    descriptorFingerprint: envelope.contractFingerprint,
    configFingerprint: envelope.configFingerprint,
    retryOf: envelope.retryOf === undefined
      ? { state: "absent" }
      : { state: "present", value: envelope.retryOf },
    failure: receiptResult === "failed" && failure !== undefined
      ? { state: "present", value: failure.failureId }
      : { state: "absent" },
    input: inputFacts,
    observations: observations.map(fact => protectReceiptFact(fact, protect)),
    decisions,
    actions: actions.map(action => protectReceiptAction(action, protect)),
    verification,
    output: outputs.map(fact => protectReceiptFact(fact, protect)),
    reuse,
    warnings,
    confidence,
    result: receiptResult,
  };
  const parsedReceipt = RunEvidenceReceiptSchema.parse(receiptData);
  const receipt = RunEvidenceReceiptSchema.parse(JSON.parse(canonicalJsonStringify(parsedReceipt)));
  assertEvidenceRefsResolve(receipt);
  if (retained !== undefined) {
    const comparison = evaluateReceiptRederivation({ run, descriptor, stored: retained, derived: receipt, checks: binding.checks });
    if (comparison.state === "incompatible") throw new Error(comparison.message);
  }
  return Object.freeze({ receipt, checks: binding.checks });
}

export function ensureRunEvidenceReceipt(
  store: EvidenceReceiptStore,
  descriptor: AnyWorkflowDescriptor,
  runId: string,
): EnsureReceiptOutcome {
  return ensureReceiptFromStore(store, descriptor, runId, deriveReceipt);
}
