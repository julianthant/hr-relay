import { retainedRunProtectedBindings, valueFreeProtectedInput } from "../../../models/write-safety/protected-input.js";
import { z } from "zod";
import type { RunRecord } from "../../../models/run/record.js";
import type { RunPreviewResult, TerminalNotRunReason } from "../../../models/run/result.js";
import { evidenceLeaves, redactEvidenceLeaf, type EvidenceValueScope } from "../../../models/trust/evidence-classification.js";
import { deriveEvidenceEntryId } from "../../../models/trust/evidence-identity.js";
import { RunEvidenceReceiptSchema, type RunEvidenceReceipt } from "../../../models/trust/evidence.js";
import type { FailureRecord } from "../../../models/trust/failure.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { GateResultRecord } from "../../../models/workflow/gates.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { ErrorCodeSchema, FingerprintSchema, type EvidenceEntryId } from "../../../rules/identity/ids.js";
import { idempotencyKeyDigestReference, redactValue } from "../../../rules/redaction/redaction.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { createCanaryEvidenceRedactor } from "../start/protected-input.js";
import type { ReceiptComposition, ReceiptWriteEvidence } from "./receipt-persistence.js";
import type { AdmittedReceipt } from "./receipt-admission.js";

type ReceiptInput = z.input<typeof RunEvidenceReceiptSchema>;
export type Fact = ReceiptInput["input"][number];
export type Decision = ReceiptInput["decisions"][number];
export type Action = ReceiptInput["actions"][number];
export type Verification = ReceiptInput["verification"][number];
export type Reuse = ReceiptInput["reuse"][number];
export type Warning = ReceiptInput["warnings"][number];

export interface NodeEvidence {
  readonly node: RuntimeFlowNode;
  readonly record?: RunCheckpointRecord;
  readonly notRun?: TerminalNotRunReason;
  readonly verificationId: EvidenceEntryId;

  readonly factIds: Map<string, EvidenceEntryId>;

  readonly values: Map<string, unknown>;
}

export interface GateEvidenceInput {
  readonly stored: GateResultRecord;
  readonly currentRunId: RunRecord["envelope"]["runId"];
  readonly nodeId: string;
  readonly workflowId: AnyWorkflowDescriptor["id"];
  readonly verificationId: EvidenceEntryId;
  readonly mandatory: boolean;
  readonly declaredDetails: ReadonlySet<string>;
  readonly entryId: (kind: Parameters<typeof deriveEvidenceEntryId>[1], key: string) => EvidenceEntryId;
  readonly evidence: Pick<NodeEvidence, "factIds" | "values">;
  readonly observations: Fact[];
  readonly decisions: Decision[];
  readonly verification: Verification[];
  readonly composition: ReceiptComposition;
}

export type ProtectReceiptField = ReturnType<typeof createCanaryEvidenceRedactor>;

export function protectReceiptFact(fact: Fact, protect: ProtectReceiptField): Fact {
  return fact.state === "satisfied" ? { ...fact, value: protect(fact.value) } : fact;
}

export function protectReceiptAction(action: Action, protect: ProtectReceiptField): Action {
  return action.proved === undefined ? action : { ...action, proved: { ...action.proved, values: action.proved.values.map(protect) } };
}

export function receiptVerdict(outcome: string, { input, observations, output, verification, warnings, actions }:
  Pick<ReceiptInput, "input" | "observations" | "output" | "verification" | "warnings" | "actions">): Pick<RunEvidenceReceipt, "confidence" | "result"> {
  const facts = [...input, ...observations, ...output];
  const unresolvedMandatoryFact = facts.some((fact) => fact.mandatory && fact.state === "unresolved");
  const unresolvedMandatoryObligation = verification.some((entry) => (
    entry.mandatory && (entry.verdict === "unknown" || entry.verdict === "ambiguous")
  ));
  const absentMandatoryObligation = verification.some((entry) => entry.mandatory && entry.verdict === "absent");
  const loadBearingWarning = warnings.some(({ loadBearing }) => loadBearing);

  const attested = actions.some(action => action.proved?.proofSource === "operator-attestation");
  const confidence = unresolvedMandatoryFact || unresolvedMandatoryObligation || absentMandatoryObligation
    ? "unknown"
    : warnings.length > 0 || attested
      ? "partial"
      : "verified";

  const receiptResult: RunEvidenceReceipt["result"] = outcome === "failed"
    ? "failed"
    : outcome !== "done"
      ? "cancelled"
      : confidence === "verified"
        ? "verified-done"
        : loadBearingWarning || confidence === "unknown"
          ? "partial"
          : attested ? "operator-confirmed" : "done-with-warnings";
  return { confidence, result: receiptResult };
}

export function settlementWarnings(entryId: GateEvidenceInput["entryId"], failure: FailureRecord | undefined,
  omittedSteps: readonly string[], writes: readonly ReceiptWriteEvidence[]): Warning[] {
  const warnings: Warning[] = [];
  if (failure !== undefined) {
    warnings.push({
      id: entryId("warning", "failure"),
      code: failure.code,
      summary: `${failure.summary} — write state at failure: ${failure.writeState}`,
      loadBearing: true,
      evidence: [],
    });
  }

  if (omittedSteps.length > 0) {
    warnings.push({
      id: entryId("warning", "step-omitted"),
      code: ErrorCodeSchema.parse("OPERATOR_OMITTED_STEP"),
      summary: `the operator omitted ${omittedSteps.length === 1 ? "one step" : `${String(omittedSteps.length)} steps`} `
        + `at start and typed the facts this run would have read there: ${omittedSteps.join(", ")}. `
        + "Every node of those steps either carries an operator-asserted value or did not run at all; "
        + "nothing under them was observed in a live system",
      loadBearing: true,
      evidence: [],
    });
  }

  for (const { intent } of writes) {
    if (intent.status === "parked" || intent.status === "retryable") {
      warnings.push({
        id: entryId("warning", `residual-write.${intent.writeIntentId}`),
        code: ErrorCodeSchema.parse("RESIDUAL_WRITE_INTENT"),
        summary: `write intent ${intent.writeIntentId} for ${intent.system} `
          + `${idempotencyKeyDigestReference(intent.idempotencyKeyDigest, false)} is still ${intent.status}; this run left an unsettled `
          + "external write behind and only ref write-safety's typed operator resolutions may release it",
        loadBearing: true,
        evidence: [],
      });
    }
  }

  return warnings;
}

export function assertEvidenceRefsResolve(receipt: RunEvidenceReceipt): void {
  const known = new Set<string>([
    `receipt:${receipt.receiptId}`,
    ...[
      ...receipt.input, ...receipt.observations, ...receipt.output,
      ...receipt.decisions, ...receipt.actions, ...receipt.verification,
      ...receipt.reuse, ...receipt.warnings,
    ].map(({ id }) => `observation:${id}`),
  ]);
  const dangling: string[] = [];
  const check = (ref: string, owner: string): void => {
    if (!known.has(ref)) dangling.push(`${owner} → ${ref}`);
  };
  for (const fact of [...receipt.input, ...receipt.observations, ...receipt.output]) {
    if (fact.state !== "satisfied") continue;
    if (fact.source.kind === "derived") {
      for (const ref of fact.source.evidence) check(ref, `fact ${fact.id}`);
    }
    if (fact.source.kind === "operator-correction") {
      check(`observation:${fact.source.supersedes}`, `fact ${fact.id}`);
    }
  }
  for (const decision of receipt.decisions) {
    for (const ref of decision.evidence) check(ref, `decision ${decision.id}`);
  }
  for (const entry of receipt.verification) {
    for (const ref of entry.evidence) check(ref, `verification ${entry.obligation}`);
  }
  for (const entry of receipt.reuse) check(entry.source, `reuse ${entry.id}`);
  for (const warning of receipt.warnings) {
    for (const ref of warning.evidence) check(ref, `warning ${warning.id}`);
  }
  if (dangling.length > 0) {
    throw new Error(
      `receipt ${receipt.receiptId} cites evidence rows it does not carry: ${dangling.join(", ")}`,
    );
  }
}

export function previewWarningSummary(preview: RunPreviewResult, stored?: string): string {
  const reached = preview.steps.flatMap(step => step.state === "delegation-preview" ? [`child stage "${step.nodeId}" previewed changes without saving`]
    : step.state === "publication-preview" ? [`publication node "${step.nodeId}" prepared its output without saving`]
    : step.state !== "transaction-preview" ? [] : [
    `transaction node "${step.nodeId}" ${step.preview.outcome.state === "would-prepare"
      ? `staged its page and observed subject ${step.preview.outcome.subject.state}`
      : `settled already-present at its ${step.preview.probe.state} probe, before anything was staged`}`,
  ]).join("; ");
  const unavailable = preview.steps.filter(step => step.state === "unavailable").map(step => step.nodeId);
  const samples = preview.steps.flatMap(step => step.state === "transaction-preview" ? step.samples : []);
  const currentSummary = `this run was a DRY RUN: ${reached || "no preparation was completed"}. `
      + (preview.coverage.state === "partial" ? preview.coverage.reason === "historical-first-transaction-only"
        ? "Historical partial preview; later stages were not recorded. " : "Some delegated work was dispatched without waiting for its preview. "
        : "Every declared stage is accounted for. ")
      + (unavailable.length === 0 ? "" : `Unavailable stages: ${unavailable.join(", ")}. `)
      + (samples.length === 0 ? "" : samples.map(sample => `${sample.label}: ${sample.field} = ${canonicalJsonStringify(sample.value)}. `).join(""))
      + "No external write was attempted — no write intent, no fence, no commit. Samples are preview-only values, never receipts or write authority.";
  const issuedSummary = historicalPreviewSummary(preview);
  return issuedSummary !== undefined && issuedSummary === stored ? issuedSummary : currentSummary;
}

function historicalPreviewSummary(preview: RunPreviewResult) {
  const first = preview.steps[0];
  let issuedSummary: string | undefined;
  if (preview.coverage.state === "partial" && preview.coverage.reason === "historical-first-transaction-only"
    && first?.state === "transaction-preview" && first.nodeId === preview.coverage.boundaryNodeId && preview.steps.length === 1) {
    const transaction = first.preview;
    const outcome = transaction.outcome.state === "would-prepare"
      ? `staged its page and observed subject ${transaction.outcome.subject.state}`
      : `settled ${transaction.outcome.state} at its ${transaction.probe.state} probe, before anything was staged`;
    issuedSummary = `this run was a DRY RUN: transaction node "${first.nodeId}" was previewed `
      + `(${outcome}, observed ${transaction.observedAt}) and the run ended `
      + "there. No external write was attempted — no write intent, no fence, no commit — so this "
      + "receipt states what WOULD have been written, never what was";
  }
  return issuedSummary;
}

function canonicalInputFingerprint(run: RunRecord) {
  const { protectedBindings, ...canonical } = run.input.parsed;
  return FingerprintSchema.parse(sha256Hex(
    `hrauto:receipt-canonical-input:v1\0${canonicalJsonStringify({ ...canonical, ...(protectedBindings === undefined || protectedBindings.length === 0 ? {} : { protectedBindings }), value: valueFreeProtectedInput(run.input.parsed.value, retainedRunProtectedBindings(run)) })}`,
  ));
}

export function receiptContext(context: AdmittedReceipt) {
  const { descriptor, run, retained, entryId, protect } = context;
  const inputFacts: Fact[] = [];
  const observations: Fact[] = [];
  const outputs: Fact[] = [];
  const decisions: Decision[] = [];
  const actions: Action[] = [];
  const verification: Verification[] = [];
  const reuse: Reuse[] = [];
  const warnings: Warning[] = [];

  const inputScope: EvidenceValueScope = { kind: "workflow-input", workflowId: descriptor.id };
  const inputFingerprint = canonicalInputFingerprint(run);
  const inputValues = new Map<string, unknown>();
  const retainedSsnDigestIds = new Set(retained?.input.flatMap(fact =>
    fact.field === "ssn" && fact.state === "satisfied"
      && fact.value.classification === "direct-identifier" && fact.value.transform === "digest"
      ? [fact.id] : []));
  for (const leaf of evidenceLeaves(run.input.parsed.value)) {
    inputValues.set(leaf.path, leaf.value);
    const id = entryId("input", leaf.path);
    const value = redactEvidenceLeaf(inputScope, leaf);

    const retainSsnDigest = leaf.field === "ssn" && value.classification === "direct-identifier"
      && value.transform === "drop" && retainedSsnDigestIds.has(id);
    inputFacts.push({
      id,
      field: leaf.field,
      mandatory: true,
      source: { kind: "input", inputFingerprint },
      state: "satisfied",
      value: protect(retainSsnDigest ? { key: leaf.path, ...redactValue("direct-identifier", "digest", leaf.value) } : value),
    });
  }
  return { ...context, inputFacts, inputValues, observations, outputs, decisions, actions, verification, reuse, warnings };
}

export type ReceiptContext = ReturnType<typeof receiptContext>;
