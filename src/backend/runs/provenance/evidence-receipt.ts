import type { ConfirmationPublication } from "../../../models/events/confirmed-operation.js";
import type { EvidenceSchemaReader } from "../../../models/storage/evidence-schema-admission.js";
import { publicTransactionKeyDigest,retainedRunProtectedBindings,valueFreeProtectedInput } from "../../../models/write-safety/protected-input.js";
import { continuationEvidenceDigest } from "../../storage/sqlite/run-continuation.js";

import { z } from "zod";
import { OcrApprovedSnapshotSchema,ocrSnapshotDigest,type OcrApprovedSnapshot } from "../../../models/ocr/review.js";
import { RunRecordSchema,type RunRecord } from "../../../models/run/record.js";
import {
DelegationTerminalEvidenceSchema,
readRunPreviewResult,
RunResultRecordSchema,
deriveCheckpointOutputDigest,
deriveTerminalDependencyDigest,
deriveTerminalFailureDigest,
terminalEvidenceResult,
type RunResultRecord,
type RunPreviewResult,
type TerminalDependencyRecord,
type TerminalNotRunReason,
} from "../../../models/run/result.js";
import type { AnyCommitTaskContract,AnyTaskContract } from "../../../models/task/task-contract.js";
import {
evidenceLeaves,
redactEvidenceLeaf,
type EvidenceLeaf,
type EvidenceValueScope,
} from "../../../models/trust/evidence-classification.js";
import {
deriveEvidenceEntryId,
deriveEvidenceReceiptId,
evidenceEntryRef,
} from "../../../models/trust/evidence-identity.js";
import {
obligationsFor,
type EvidenceObligation,
type EvidenceObligationSource,
} from "../../../models/trust/evidence-obligations.js";
import {
ActionWriteProofSchema,
RunEvidenceReceiptSchema,
type ActionWriteProof,
type RunEvidenceReceipt,
} from "../../../models/trust/evidence.js";
import { FailureRecordSchema,type FailureRecord } from "../../../models/trust/failure.js";
import {
findGateDecision,
findSnapshotApprovalDecision,
gateDecisionArm,
gateDecisionFor,
} from "../../../models/trust/gate-decisions.js";
import { SchemaBoundCanonicalValueSchema,deriveSchemaHash,schemaBoundValueSchema } from "../../../models/validation/schema-bound-value.js";
import {
RunCheckpointRecordSchema,checkpointRecordKey,
type FactProvenance,
type RunCheckpointRecord,
} from "../../../models/workflow/checkpoint.js";
import { GateResultRecordSchema,type GateResultRecord,type OperatorGateResultRecord } from "../../../models/workflow/gates.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { evaluateNodeCondition } from "../../../models/workflow/node-condition.js";
import { stepOmissionFactsSchema } from "../../../models/workflow/step-omission.js";
import { runWorkbookReferenceTypeIds } from "../../../models/dashboard/workbooks.js";
import {
ErrorCodeSchema,
FingerprintSchema,
type EvidenceEntryId,
} from "../../../rules/identity/ids.js";
import {
idempotencyKeyDigestReference,
redactValue,
} from "../../../rules/redaction/redaction.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import {
TransactionOutcomeSchema,
WriteAttemptRecordSchema,
WriteIntentRecordSchema,
type TransactionOutcome,
type WriteAttemptRecord,
type WriteIntentRecord,
} from "../../../rules/write-safety/write-safety.js";
import {
descriptorRuntimeNodes,
workflowDryRunSupport,
workflowTerminalResultExecution,
type AnyWorkflowDescriptor,
} from "../../../workflow-kit/workflow.js";
import { OcrReviewRefusedError } from "../../processing/ocr/review-authority.js";
import { createCanaryEvidenceRedactor } from "../start/protected-input.js";
import {
assertRetainedReceiptDependencies,
evaluateReceiptDerivationBinding,
evaluateReceiptRederivation,
type ReceiptBindingCheckResult,
} from "../../runtime/writes/receipt-derivation-binding.js";

/* ── inputs ──────────────────────────────────────────────────────────────── */

export interface ReceiptWriteEvidence {
  readonly intent: WriteIntentRecord;
  readonly attempts: readonly WriteAttemptRecord[];
}

type ReadConfirmedWrite = (writeIntentId: string) => Pick<ConfirmationPublication, "checkpoint" | "ledger"> | undefined;

export interface ReceiptBuildInput {
  readonly readConfirmedWrite?: ReadConfirmedWrite;
  readonly schemaReader?: EvidenceSchemaReader;
  readonly settlementVersion?: number;
  readonly descriptor: AnyWorkflowDescriptor;
  /** The TERMINAL run record. A non-terminal run has no settled verdict. */
  readonly run: unknown;
  /** Present exactly when the run ended `done`. */
  readonly result?: unknown;
  /** Present exactly when the run ended `failed`. */
  readonly failure?: unknown;
  /** Every checkpoint row for the run's logical item, any attempt. */
  readonly checkpoints: readonly unknown[];
  /** Every write intent this run fenced, with its attempt rows. */
  readonly writes?: readonly ReceiptWriteEvidence[];

  readonly gateResults?: readonly unknown[];
  readonly continuedGateResults?: readonly unknown[];
  readonly delegations?: readonly unknown[];
  readonly authenticateSnapshotApproval?: (gate: OperatorGateResultRecord) => OcrApprovedSnapshot;
}

/* ── node helpers ────────────────────────────────────────────────────────── */

function contractOf(node: RuntimeFlowNode): AnyTaskContract | undefined {
  if (node.kind === "task") return node.uses;
  if (node.kind === "transaction") return node.commit.uses;
  return undefined;
}

function transactionOutputValue(record: RunCheckpointRecord): unknown {
  return SchemaBoundCanonicalValueSchema.parse(recordedTransactionOutcome(record).output).value;
}

function contractOutputOf(node: RuntimeFlowNode, record: RunCheckpointRecord): unknown {
  if (node.kind !== "transaction") return record.output.value;
  return transactionOutputValue(record);
}

function scopeOf(node: RuntimeFlowNode): EvidenceValueScope {
  const contract = contractOf(node);
  if (contract === undefined) {
    throw new Error(`node "${node.id}" (${node.kind}) owns no task contract and has no evidence scope`);
  }
  return { kind: "task-output", taskId: contract.id };
}


function isLocalProjection(contract: AnyTaskContract): boolean {
  return contract.id.startsWith("workflow:");
}

function finiteFreshnessLimit(contract: AnyTaskContract): number | undefined {
  if (contract.effect !== "read") return undefined;
  const limit = contract.freshness.defaultMaxAgeMs;
  return Number.isFinite(limit) && limit > 0 ? Math.trunc(limit) : undefined;
}

/* ── receipt assembly ────────────────────────────────────────────────────── */


type ReceiptInput = z.input<typeof RunEvidenceReceiptSchema>;
type Fact = ReceiptInput["input"][number];
type Decision = ReceiptInput["decisions"][number];
type Action = ReceiptInput["actions"][number];
type Verification = ReceiptInput["verification"][number];
type Reuse = ReceiptInput["reuse"][number];
type Warning = ReceiptInput["warnings"][number];

interface NodeEvidence {
  readonly node: RuntimeFlowNode;
  readonly record?: RunCheckpointRecord;
  readonly notRun?: TerminalNotRunReason;
  readonly verificationId: EvidenceEntryId;
  /** leaf path → the observation entry that carries it. */
  readonly factIds: Map<string, EvidenceEntryId>;
  /** leaf path → the RAW value, for declared cross-source obligations. */
  readonly values: Map<string, unknown>;
}

function canonicalInputFingerprint(run: RunRecord) {
  const { protectedBindings, ...canonical } = run.input.parsed;
  return FingerprintSchema.parse(sha256Hex(
    `hrauto:receipt-canonical-input:v1\0${canonicalJsonStringify({ ...canonical, ...(protectedBindings === undefined || protectedBindings.length === 0 ? {} : { protectedBindings }), value: valueFreeProtectedInput(run.input.parsed.value, retainedRunProtectedBindings(run)) })}`,
  ));
}

function provenanceFor(record: RunCheckpointRecord, lookupPath: string): FactProvenance | undefined {
  return record.provenance
    .filter((fact) => fact.path === lookupPath || lookupPath.startsWith(`${fact.path}.`))
    .sort((left, right) => right.path.length - left.path.length)[0];
}

function pickCheckpoint(
  records: readonly RunCheckpointRecord[],
  nodeId: string,
  envelope: RunRecord["envelope"],
  dependency: TerminalDependencyRecord | undefined,
): RunCheckpointRecord | undefined {
  const candidates = records.filter(row => row.nodeId === nodeId && row.attempt <= envelope.attempt);
  if (candidates.length === 0) return undefined;
  if (dependency?.state === "not-run") {
    const current = candidates.find(row => row.attempt === envelope.attempt);
    if (current?.assertion !== undefined) {
      throw new Error(
        `run ${envelope.runId}'s terminal record cites node "${nodeId}" as not-run (${dependency.reason}), and its `
        + `checkpoint is marked as an operator assertion for step "${current.assertion.step}"; a receipt may not call an `
        + "asserted value a node that produced nothing",
      );
    }
    if (current !== undefined) throw new Error(`receipt-not-run-conflict: ${nodeId}`);
    return undefined;
  }
  if (dependency?.state === "resolved") {
    const cited = dependency.checkpoint;
    const record = candidates.find(row => row.runId === cited.runId && row.workflowId === cited.workflowId
      && row.itemId === cited.itemId && row.attempt === cited.attempt && row.claimGeneration === cited.claimGeneration);
    if (record === undefined || record.output.schemaHash !== dependency.outputSchemaHash
      || record.descriptorVersion !== dependency.descriptorVersion || record.contractFingerprint !== dependency.contractFingerprint
      || record.implFingerprint !== dependency.implFingerprint) throw new Error(`receipt-checkpoint-citation-mismatch: ${nodeId}`);
    return record;
  }
  // Select the latest execution within the latest attempt; a gate resume can re-execute a node.
  return candidates.filter(row => dependency?.state !== "asserted"
    || (row.attempt === envelope.attempt && row.runId === envelope.runId))
    .sort((left, right) => right.attempt - left.attempt || right.claimGeneration - left.claimGeneration)[0];
}

export type ReceiptComposition = RunEvidenceReceipt["composition"];
export const LATEST_RECEIPT_COMPOSITION = 5 satisfies ReceiptComposition;

/** The one sentence a receipt says about each closed not-run reason; a new reason must be authored here, never inherited. */
const NOT_RUN_SENTENCE: Record<TerminalNotRunReason, (id: string) => string> = {
  "condition-false": (id) => `node "${id}" did not run: its declared \`when\` condition was false for this run's input`,
  "branch-not-selected": (id) => `node "${id}" did not run: the branch controller selected another case`,
  "step-omitted": (id) => `node "${id}" did not run: the operator omitted its step at start`,
  "required-evidence-unavailable": (id) => `node "${id}" did not run: required evidence was unavailable after a Start omission`,
  // Unreachable by construction (the sealed factory refuses it as a not-run
  // reason), authored so the closed map stays exhaustive rather than defaulted.
  "operator-asserted": (id) => `node "${id}" did not run: the operator asserted its facts at start`,
};

function recordedTransactionOutcome(record: RunCheckpointRecord): TransactionOutcome {
  const parsed = TransactionOutcomeSchema.safeParse(record.output.value);
  if (!parsed.success) {
    throw new Error(
      `transaction checkpoint ${record.nodeId} does not store a recorded transaction outcome, so `
      + "nothing durable proves this write: " + parsed.error.message,
    );
  }
  return parsed.data;
}

export function deriveActionWriteProof(input: Readonly<{
  commitContract: AnyCommitTaskContract;
  /** The transaction node's checkpoint row (raw or parsed). */
  record: unknown;
  intent: WriteIntentRecord | undefined;
  composition?: ReceiptComposition;
  schemaReader?: EvidenceSchemaReader;
}>): ActionWriteProof {
  if(input.composition!==undefined)RunEvidenceReceiptSchema.shape.composition.parse(input.composition);
  const { commitContract, intent } = input;
  const record = RunCheckpointRecordSchema.parse(input.record);
  const outcome = recordedTransactionOutcome(record);
  if (intent === undefined) {
    throw new Error(
      `transaction checkpoint ${record.nodeId} stores a settled "${outcome.disposition}" outcome for `
      + `${commitContract.id} (proof source ${outcome.proofSource}), but no durable write intent row `
      + "pairs with it. The sequencer records the intent before any outcome settles, so this is a "
      + "recorder/store failure — refusing to describe the write as if the absence were a fact",
    );
  }
  const declaredProofHash = deriveSchemaHash(commitContract.writeSafety.completion.proofSchema, "output");
  const admittedProofHash = input.schemaReader?.({ kind: "checkpoint-proof", id: checkpointRecordKey(record) }, record, outcome.proof.schemaHash, declaredProofHash) ?? outcome.proof.schemaHash;
  const durableProof = intent.status === "committed" ? intent.completionProof : intent.status === "observed-present" ? intent.observedProof : undefined;
  const durableHash = input.schemaReader === undefined || durableProof === undefined ? declaredProofHash
    : input.schemaReader({ kind: "write-proof", id: intent.writeIntentId, generation: intent.generation }, intent, durableProof.schemaHash, declaredProofHash);
  if (admittedProofHash !== declaredProofHash || durableHash !== declaredProofHash) {
    throw new Error(
      `transaction checkpoint ${record.nodeId} stores a completion proof bound to schema `
      + `${outcome.proof.schemaHash}, and ${commitContract.id} now declares ${declaredProofHash}; `
      + "refusing to redact a proof under a declaration authored for a different shape",
    );
  }
  return writeProofFromOutcome(commitContract.id, commitContract.writeSafety.completion.kind, outcome, intent);
}

export class ReceiptWriteCompletionAuthorityUnavailableError extends Error {
  constructor() {
    super("receipt-write-completion-authority-unavailable");
    this.name = "ReceiptWriteCompletionAuthorityUnavailableError";
  }
}

function matchesReceiptWriteOwner(intent: WriteIntentRecord, envelope: RunRecord["envelope"], outcome: TransactionOutcome): boolean {
  return intent.workflowId === envelope.workflow && intent.itemId === envelope.itemId
    && (intent.status === "observed-present" || (intent.status === "committed" && outcome.proofSource === "durable-intent")
      || (intent.runId === envelope.runId && intent.runAttempt === envelope.attempt));
}

function retainedWriteProof(input: {
  intent: WriteIntentRecord;
  outcome: TransactionOutcome;
  record: RunCheckpointRecord;
  envelope: RunRecord["envelope"];
  readConfirmedWrite: ReadConfirmedWrite | undefined;
  declaredCompletion?: ActionWriteProof["completion"];
}): ActionWriteProof {
  const { intent, outcome, record, envelope, declaredCompletion } = input;
  if (!matchesReceiptWriteOwner(intent, envelope, outcome)) throw new Error("receipt-write-owner-conflict");
  if (intent.status === "observed-present" && outcome.disposition !== "already-present") throw new Error("receipt-write-proof-conflict");
  const durable = intent.status === "committed" ? intent.completionProof : intent.status === "observed-present" ? intent.observedProof : undefined;
  if (durable !== undefined && canonicalJsonStringify(durable) !== canonicalJsonStringify(outcome.proof)) {
    throw new Error("receipt-write-proof-conflict");
  }
  const publication = intent.status === "committed" && outcome.proofSource !== "live-probe"
    ? input.readConfirmedWrite?.(intent.writeIntentId) : undefined;
  if (publication === undefined) {
    if (outcome.disposition === "committed" || declaredCompletion === undefined
      || (intent.status === "committed" && (intent.runId !== envelope.runId || intent.runAttempt !== envelope.attempt))) {
      throw new ReceiptWriteCompletionAuthorityUnavailableError();
    }
    return writeProofFromOutcome(intent.taskId, declaredCompletion, outcome, intent);
  }
  // A reused write's publication belongs to the intent that originally crossed the fence.
  const { ledger, checkpoint } = publication;
  const published = recordedTransactionOutcome(checkpoint);
  if (intent.status !== "committed" || ledger.runId !== intent.runId || ledger.attempt !== intent.runAttempt
    || ledger.workflowId !== intent.workflowId || ledger.itemId !== intent.itemId || ledger.system !== intent.system
    || ledger.idempotencyKey !== intent.idempotencyKey || ledger.idempotencyKeyDigest !== intent.idempotencyKeyDigest
    || ledger.writeIntentId !== intent.writeIntentId || ledger.intentGeneration !== intent.generation
    || ledger.bindingProofDigest !== intent.bindingProofDigest || ledger.fencedAt !== intent.fencedAt
    || ledger.confirmedAt !== intent.confirmedAt || (ledger.runId === envelope.runId && ledger.traceId !== envelope.traceId)) {
    throw new Error("receipt-write-publication-conflict");
  }
  if (checkpoint.runId !== ledger.runId || checkpoint.attempt !== ledger.attempt || checkpoint.workflowId !== ledger.workflowId
    || checkpoint.itemId !== ledger.itemId || checkpoint.writtenAt !== ledger.confirmedAt
    || published.disposition !== "committed" || published.proofSource !== ledger.proofSource || published.confirmedAt !== ledger.confirmedAt
    || canonicalJsonStringify(ledger.proof) !== canonicalJsonStringify(outcome.proof)
    || canonicalJsonStringify(published.proof) !== canonicalJsonStringify(ledger.proof)
    || (outcome.disposition === "committed" ? canonicalJsonStringify(checkpoint) !== canonicalJsonStringify(record)
      : Date.parse(ledger.confirmedAt) > Date.parse(outcome.observedAt))) throw new Error("receipt-write-publication-conflict");
  return writeProofFromOutcome(intent.taskId, ledger.completionKind, outcome, intent);
}

function transactionDecisions(entryId: GateEvidenceInput["entryId"], nodeId: string, actionId: string,
  outcome: TransactionOutcome, intent?: WriteIntentRecord): Decision[] {
  const evidence = [evidenceEntryRef(actionId)];
  const decisions: Decision[] = [{
    id: entryId("decision", `dedupe.${nodeId}`),
    kind: "dedupe", outcome: outcome.disposition === "committed" ? "taken" : "not-taken",
    reason: outcome.disposition === "committed"
      ? `the permanent key was not already satisfied, so this run fenced and committed once (proof source: ${outcome.proofSource})`
      : `the permanent key was ALREADY satisfied (proof source: ${outcome.proofSource}); this run performed no second write`,
    evidence,
  }];
  if (intent !== undefined) decisions.push({
    id: entryId("decision", `identity.${nodeId}`), kind: "identity", outcome: "approved", reason: subjectReason(intent), evidence,
  });
  return decisions;
}

function writeProofFromOutcome(taskId: WriteIntentRecord["taskId"], completion: ActionWriteProof["completion"],
  outcome: TransactionOutcome, intent: WriteIntentRecord): ActionWriteProof {
  const scope: EvidenceValueScope = { kind: "write-proof", taskId };
  return ActionWriteProofSchema.parse({
    system: intent.system,
    idempotencyKeyDigest: publicTransactionKeyDigest(intent.idempotencyKeyDigest, false),
    completion,
    proofSource: outcome.proofSource,
    values: evidenceLeaves(outcome.proof.value).map((leaf) => redactEvidenceLeaf(scope, leaf)),
    recordedAt: outcome.disposition === "committed" ? outcome.confirmedAt : outcome.observedAt,
  });
}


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
  RunEvidenceReceiptSchema.shape.composition.parse(composition);
  const { descriptor } = input;
  const run = RunRecordSchema.parse(input.run);
  const { envelope, lifecycle } = run;
  const protect = createCanaryEvidenceRedactor(run.input);
  if (lifecycle.state !== "terminal") {
    throw new Error(
      `run ${envelope.runId} is ${lifecycle.state}; a receipt states a settled verdict and a `
      + "non-terminal run has none",
    );
  }
  if (lifecycle.outcome === "interrupted") {
    throw new Error(
      `run ${envelope.runId} ended interrupted; ref write-safety recovery will requeue or settle it, and a `
      + "receipt may not name a verdict recovery has not reached",
    );
  }
  const result: RunResultRecord | undefined = input.result === undefined
    ? undefined
    : RunResultRecordSchema.parse(input.result);
  const failure: FailureRecord | undefined = input.failure === undefined
    ? undefined
    : FailureRecordSchema.parse(input.failure);
  if (lifecycle.outcome === "done" && result === undefined) {
    throw new Error(`run ${envelope.runId} is terminal done but no run result was supplied`);
  }
  if (lifecycle.outcome === "failed" && failure === undefined) {
    throw new Error(`run ${envelope.runId} is terminal failed but no failure record was supplied`);
  }
  if (failure !== undefined && failure.failureId !== lifecycle.failureId) {
    throw new Error(
      `failure ${failure.failureId} is not run ${envelope.runId}'s terminal failure `
      + `(${String(lifecycle.failureId)})`,
    );
  }
  if (result === undefined) throw new Error("terminal-evidence-result-missing");
  const terminalEvidence = terminalEvidenceResult(result);
  if (terminalEvidence !== undefined) {
    if (result === undefined || result.runId !== envelope.runId || result.workflowId !== envelope.workflow
      || result.attempt !== envelope.attempt || result.configFingerprint !== envelope.configFingerprint
      || result.configSnapshotId !== envelope.configSnapshotId || result.descriptorVersion !== envelope.descriptorVersion
      || result.contractFingerprint !== envelope.contractFingerprint || result.createdAt !== lifecycle.endedAt) throw new Error("terminal-evidence-receipt-identity-mismatch");
    if (terminalEvidence.kind === "failed-evidence") {
      if (lifecycle.outcome !== "failed" || failure === undefined
        || deriveTerminalFailureDigest(failure) !== terminalEvidence.failureDigest
        || failure.failureId !== terminalEvidence.authorization.failureId
        || run.completion === undefined || run.completion.kind !== "failed"
        || run.completion.expectedVersion !== terminalEvidence.authorization.expectedVersion
        || canonicalJsonStringify(run.completion.claim) !== canonicalJsonStringify(terminalEvidence.authorization.claim)
        || run.completion.authorizedAt !== terminalEvidence.authorization.authorizedAt) throw new Error("terminal-failure-result-mismatch");
    } else if (lifecycle.outcome !== terminalEvidence.outcome || run.version < terminalEvidence.appliedVersion) throw new Error("terminal-evidence-outcome-mismatch");
  } else if (result !== undefined && lifecycle.outcome !== "done") throw new Error("terminal-evidence-payload-required");
  const checkpoints = input.checkpoints.map((record) => RunCheckpointRecordSchema.parse(record));
  for (const record of checkpoints) {
    if (record.workflowId !== envelope.workflow || record.itemId !== envelope.itemId) {
      throw new Error(
        `checkpoint ${record.nodeId} belongs to ${record.workflowId}/${record.itemId}, not to `
        + `run ${envelope.runId}'s logical item`,
      );
    }
  }
  const writes = (input.writes ?? []).map((entry) => Object.freeze({
    intent: WriteIntentRecordSchema.parse(entry.intent),
    attempts: entry.attempts.map((attempt) => WriteAttemptRecordSchema.parse(attempt)),
  }));
  const gateResults = (input.gateResults ?? []).map((row) => GateResultRecordSchema.parse(row));
  for (const row of gateResults) {
    if (row.runId !== envelope.runId) {
      throw new Error(
        `gate result for "${row.gateId}" belongs to run ${row.runId}, not to run ${envelope.runId}; `
        + "refusing to attribute another run's operator decision to this one",
      );
    }
  }
  const nodes = descriptorRuntimeNodes(descriptor);
  const continuedGateResults = (input.continuedGateResults ?? []).map(row => GateResultRecordSchema.parse(row));
  for (const row of continuedGateResults) {
    const reference = envelope.continuation?.gates.find(reference => reference.nodeId === row.nodeId);
    const node = nodes.find(node => node.kind === "gate" && node.id === row.nodeId);
    if (findGateDecision(envelope.workflow, row.gateId)?.resolution.source !== "workbook-reference"
      || node?.kind !== "gate" || String(row.nodeId) !== String(row.gateId)
      || row.runId === envelope.runId || "source" in row || reference === undefined || reference.runId !== row.runId
      || reference.gateId !== row.gateId || reference.digest !== continuationEvidenceDigest(row)) {
      throw new Error("receipt-continued-gate-membership-invalid");
    }
    schemaBoundValueSchema(node.result, deriveSchemaHash(node.result, "output")).parse(row.result);
  }
  const admittedGateResults = [...gateResults, ...continuedGateResults];
  const gateResultsByNode = new Map<string, GateResultRecord>();
  for (const row of admittedGateResults) {
    if (gateResultsByNode.has(String(row.gateId))) throw new Error("receipt-gate-evidence-duplicate");
    gateResultsByNode.set(String(row.gateId), row);
  }
  const delegations = (input.delegations ?? []).map(row => DelegationTerminalEvidenceSchema.parse(row));
  for (const row of gateResults) {
    const approval = findSnapshotApprovalDecision(envelope.workflow, row.gateId);
    if (approval === undefined) continue;
    if ("source" in row || input.authenticateSnapshotApproval === undefined) throw new OcrReviewRefusedError();
    const reference = approval.result.safeParse(row.result.value);
    if (!reference.success || String(row.nodeId) !== String(row.gateId)
      || row.result.schemaHash !== deriveSchemaHash(approval.result, "output")
      || row.runId !== reference.data.sourceRunId || row.commandId !== reference.data.snapshotId
      || row.resolvedBy !== "local-operator") throw new OcrReviewRefusedError();
    const snapshot = OcrApprovedSnapshotSchema.parse(input.authenticateSnapshotApproval(row));
    if (snapshot.snapshotId !== reference.data.snapshotId || snapshot.sourceRunId !== reference.data.sourceRunId
      || snapshot.revision !== reference.data.revision || ocrSnapshotDigest(snapshot) !== reference.data.digest
      || snapshot.approvedBy !== row.resolvedBy || snapshot.approvedAt !== row.resolvedAt) throw new OcrReviewRefusedError();
  }
  const bindingInput = {
    ...(input.schemaReader === undefined ? {} : { schemaReader: input.schemaReader }),
    descriptor,
    run,
    ...(result === undefined ? {} : { result }),
    checkpoints,
    writes: writes.map((entry) => entry.intent),
    gateResults: admittedGateResults,
    delegations,
  };
  const binding = evaluateReceiptDerivationBinding(bindingInput);
  if (binding.state === "incompatible" && (retained === undefined || descriptor.id !== envelope.workflow)) {
    throw new Error(binding.message);
  }

  const receiptId = deriveEvidenceReceiptId(envelope.runId, envelope.attempt, input.settlementVersion);
  const generatedAt = lifecycle.endedAt;
  const entryId = (
    kind: Parameters<typeof deriveEvidenceEntryId>[1],
    key: string,
  ): EvidenceEntryId => deriveEvidenceEntryId(receiptId, kind, key);

  const inputFacts: Fact[] = [];
  const observations: Fact[] = [];
  const outputs: Fact[] = [];
  const decisions: Decision[] = [];
  const actions: Action[] = [];
  const verification: Verification[] = [];
  const reuse: Reuse[] = [];
  const warnings: Warning[] = [];

  /* ── input ─────────────────────────────────────────────────────────────── */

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
    // Retained digests select the original transform. The digest still comes from run authority.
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

  const omittedSteps = [...new Set((envelope.stepOmissions ?? []).map((entry) => String(entry.step)))].sort();
  if (binding.state === "incompatible" && retained !== undefined) {
    assertRetainedReceiptDependencies(bindingInput, result);
    checkHistoricalReceipt({ receipt: retained, run, result, receiptId, inputFacts, checkpoints, protect,
      gates: admittedGateResults, writes, failure, omittedSteps, readConfirmedWrite: input.readConfirmedWrite });
    return { receipt: retained, checks: binding.checks };
  }

  /* ── node walk ─────────────────────────────────────────────────────────── */

  const terminalByNode = new Map(result.dependencies.map(dependency => [String(dependency.nodeId), dependency]));
  for (const cited of result.dependencies) {
    if (cited.state !== "asserted") continue;
    const nodeId = cited.nodeId;
    const stored = pickCheckpoint(checkpoints, nodeId, envelope, cited);
    if (stored?.assertion === undefined) {
      throw new Error(
        `run ${envelope.runId}'s terminal record cites node "${nodeId}" as asserted for step "${cited.step}", `
        + "and authority holds no checkpoint row marked as an assertion for it; a receipt may not "
        + "describe an operator assertion no durable row carries",
      );
    }
    if (stored.assertion.step !== cited.step || stored.assertion.assertedAt !== cited.assertedAt) {
      throw new Error(
        `run ${envelope.runId}'s checkpoint for node "${nodeId}" was asserted for step `
        + `"${stored.assertion.step}" at ${stored.assertion.assertedAt}, and its terminal record cites step `
        + `"${cited.step}" at ${cited.assertedAt}; the two authorities disagree about this assertion`,
      );
    }
    // Step and instant bind the act; schema and digest bind the asserted value.
    if (stored.output.schemaHash !== cited.outputSchemaHash) {
      throw new Error(
        `run ${envelope.runId}'s asserted checkpoint for node "${nodeId}" was parsed with output schema `
        + `${stored.output.schemaHash}, and its terminal record cites ${cited.outputSchemaHash}; the two `
        + "authorities disagree about which schema bound this assertion's value",
      );
    }
    const storedDigest = deriveCheckpointOutputDigest(stored.output);
    if (storedDigest !== cited.outputDigest) {
      throw new Error(
        `run ${envelope.runId}'s asserted checkpoint for node "${nodeId}" disagrees with its terminal output binding; `
        + "the terminal derive did not consume the value "
        + "this row carries",
      );
    }
  }
  const terminalDependencies = new Set(
    workflowTerminalResultExecution(descriptor).dependsOn.map(String),
  );

  const terminalResultVerificationId = entryId("verification", "completion.terminal-result");
  const byNode = new Map<string, NodeEvidence>();
  for (const node of nodes) {
    const id = String(node.id);
    const dependency = terminalByNode.get(id);
    byNode.set(id, {
      node,
      record: pickCheckpoint(checkpoints, id, envelope, dependency),
      notRun: dependency?.state === "not-run" ? dependency.reason : undefined,
      verificationId: entryId("verification", `node.${id}`),
      factIds: new Map(),
      values: new Map(),
    });
  }

  /** The descriptor's OWN declaration of what matters on a surface (ref workflow-model ). */
  const declaredDetails = new Set(
    descriptor.details.flatMap((detail) => "nodeId" in detail.source ? [`${detail.source.nodeId}\u0000${detail.source.fieldPath}`] : []),
  );

  for (const node of nodes) {
    const id = String(node.id);
    const evidence = byNode.get(id);
    if (evidence === undefined) continue;
    const { record } = evidence;
    const contract = contractOf(node);

    if (node.kind === "gate") {
      const snapshotApproval = findSnapshotApprovalDecision(descriptor.id, id);
      const withheld = snapshotApproval !== undefined && evidence.notRun === "step-omitted"
        && descriptor.stepOmissions.some(spec => spec.off === "values" && spec.skipsGatesAndTransactions === true && spec.skips?.includes(id)
          && envelope.stepOmissions?.some(entry => entry.workflow === undefined && entry.step === spec.step
            && stepOmissionFactsSchema(spec.form).safeParse(entry.facts).success));
      if (withheld && gateResultsByNode.has(id)) throw new OcrReviewRefusedError();
      // An inapplicable conditional gate produces no synthetic operator decision.
      if (node.resolvedBy === "operator" && node.when !== undefined
        && node.dependsOn.every((dependency) => byNode.get(String(dependency))?.record !== undefined)) {
        const outputs = Object.fromEntries(node.dependsOn.map((dependency) => {
          const upstream = byNode.get(String(dependency))?.record;
          if (upstream === undefined) throw new Error(`conditional gate ${id} lost dependency ${dependency}`);
          return [String(dependency), upstream.output.value];
        }));
        if (!evaluateNodeCondition(node.when, { input: run.input.parsed.value, outputs, references: runWorkbookReferenceTypeIds(run.input.workbookReferences) })) {
          if (gateResultsByNode.has(id)) throw new Error(`inapplicable gate ${id} carries an operator result`);
          const decisionId = entryId("decision", `not-run.${id}`);
          const operand = node.when.of;
          if (operand.from === "input" && !inputValues.has(String(operand.path))) {
            throw new Error(`inapplicable gate ${id} reads input field ${String(operand.path)}, which carries no input fact`);
          }
          decisions.push({
            id: decisionId, kind: "branch", outcome: "not-taken",
            reason: `gate "${id}" was not required by its declared evidence condition; no operator decision was made`,
            evidence: operand.from === "input"
              ? [evidenceEntryRef(entryId("input", String(operand.path)))]
              : node.dependsOn.map((dependency) => evidenceEntryRef(entryId("verification", `node.${dependency}`))),
          });
          verification.push({ id: evidence.verificationId, obligation: `node.${id}`, mandatory: false,
            verdict: "absent", evidence: [evidenceEntryRef(decisionId)] });
          continue;
        }
      }
      const stored = gateResultsByNode.get(id);
      if (stored !== undefined) {
        emitGateEvidence({
          stored,
          currentRunId: envelope.runId,
          nodeId: id,
          workflowId: descriptor.id,
          verificationId: evidence.verificationId,
          mandatory: terminalDependencies.has(id),
          declaredDetails,
          entryId,
          evidence,
          observations,
          decisions,
          verification,
          composition,
        });
        continue;
      }
      if (lifecycle.outcome === "done" && snapshotApproval !== undefined && !withheld) throw new OcrReviewRefusedError();
    }

    if (record === undefined) {
      const reason = evidence.notRun;
      if (reason !== undefined) {
        const decisionId = entryId("decision", `not-run.${id}`);
        decisions.push({
          id: decisionId,
          kind: "branch",
          outcome: "not-taken",
          reason: NOT_RUN_SENTENCE[reason](id),
          evidence: [evidenceEntryRef(terminalResultVerificationId)],
        });
        verification.push({
          id: evidence.verificationId,
          obligation: `node.${id}`,
          mandatory: false,
          verdict: "absent",
          evidence: [evidenceEntryRef(decisionId)],
        });
      } else {
        verification.push({
          id: evidence.verificationId,
          obligation: `node.${id}`,
          mandatory: terminalDependencies.has(id),
          verdict: "unknown",
          evidence: [],
        });
      }
      continue;
    }
    if (contract === undefined) {
      throw new Error(`node "${id}" stored a checkpoint but owns no task contract to interpret it`);
    }
    if (record.assertion !== undefined) {
      emitAssertedNodeEvidence({
        composition,
        assertion: record.assertion,
        record,
        node,
        nodeId: id,
        taskId: contract.id,
        scope: scopeOf(node),
        declaredDetails,
        entryId,
        evidence,
        omittedSteps,
        runId: envelope.runId,
        citedResolved: terminalByNode.get(id)?.state === "resolved",
        observations,
        decisions,
        verification,
      });
      continue;
    }

    const scope = scopeOf(node);
    const replayed = record.runId !== envelope.runId || record.attempt !== envelope.attempt
      || Number(record.claimGeneration) !== Number(run.claimGeneration);
    const checkpointFingerprint = deriveCheckpointOutputDigest(record.output);
    const nodeLeaves = evidenceLeaves(contractOutputOf(node, record));

    for (const leaf of nodeLeaves) {
      const factId = entryId("observation", `${id}.${leaf.path}`);
      evidence.factIds.set(leaf.path, factId);
      evidence.values.set(leaf.path, leaf.value);
      const provenance = provenanceFor(
        record,
        node.kind === "transaction" ? `output.value.${leaf.path}` : leaf.path,
      );
      const mandatory = declaredDetails.has(`${id}\u0000${leaf.path}`);
      observations.push(observationFact({
        composition,
        factId,
        entryId,
        nodeId: id,
        taskId: contract.id,
        leaf,
        scope,
        provenance,
        replayed,
        checkpointFingerprint,
        writtenAt: record.writtenAt,
        upstream: node.dependsOn
          .map((dependency) => byNode.get(String(dependency))?.verificationId)
          .filter((value): value is EvidenceEntryId => value !== undefined),
        mandatory,
        supersededFacts: observations,
      }));
    }

    /* action */
    const occurredAt = record.writtenAt;
    if (node.kind === "transaction") {
      const outcome = recordedTransactionOutcome(record);
      // Checkpoint rows lack intent IDs; a duplicated task ID cannot safely join to a first matching intent.
      const matchingWrites = writes.filter((entry) => entry.intent.taskId === contract.id);
      if (matchingWrites.length > 1) {
        throw new Error(
          `run ${envelope.runId} supplies ${matchingWrites.length} write intents for commit contract `
          + `${contract.id} (${matchingWrites.map((entry) => entry.intent.writeIntentId).join(", ")}); `
          + `the checkpoint for node "${id}" names no intent id, so the fence identity cannot be `
          + "attributed to one of them — refusing to guess which intent proved this write",
        );
      }
      const write = matchingWrites[0];
      actions.push({
        id: entryId("action", `${id}.prepare`),
        taskId: node.prepare.uses.id,
        kind: "prepare",
        writeState: "prepared",
        occurredAt,
      });
      const commitAction = commitActionOf({
        id: entryId("action", `${id}.commit`), taskId: contract.id, occurredAt, write,
      });
      const descriptorDrifted = descriptor.contractFingerprint !== envelope.contractFingerprint;
      if (retained !== undefined && write !== undefined && (write.intent.status === "committed" || write.intent.status === "observed-present")) {
        const rule = node.commit.uses.writeSafety.completion;
        const sameRule = !descriptorDrifted && outcome.proof.schemaHash === deriveSchemaHash(rule.proofSchema, "output");
        if (!sameRule) assertRetainedReceiptDependencies(bindingInput, result);
        commitAction.proved = retainedWriteProof({ intent: write.intent, outcome, record, envelope,
          readConfirmedWrite: input.readConfirmedWrite, ...(sameRule ? { declaredCompletion: rule.kind } : {}) });
      } else if (retained !== undefined && descriptorDrifted && outcome.disposition === "already-present") {
        throw new ReceiptWriteCompletionAuthorityUnavailableError();
      } else {
        commitAction.proved = deriveActionWriteProof({
          ...(input.schemaReader === undefined ? {} : { schemaReader: input.schemaReader }),
          composition, commitContract: node.commit.uses, record, intent: write?.intent,
        });
      }
      actions.push(commitAction);
      decisions.push(...transactionDecisions(entryId, id, commitAction.id, outcome, write?.intent));
    } else {
      actions.push({
        id: entryId("action", `${id}.read`),
        taskId: contract.id,
        kind: isLocalProjection(contract) ? "local-projection" : "external-read",
        writeState: "not-attempted",
        occurredAt,
      });
      if (contract.subject.kind !== "none") {
        decisions.push({
          id: entryId("decision", `identity.${id}`),
          kind: "identity",
          outcome: "approved",
          reason: `contract ${contract.id} binds the subject by observing `
            + `"${contract.subject.observe}" and matching it ${contract.subject.match} `
            + `${contract.subject.requiredAt}; the task refuses its output on a mismatch, and this `
            + "node returned a schema-valid, provenance-complete output",
          evidence: [evidenceEntryRef(evidence.verificationId)],
        });
      }
    }

    /* reuse */
    const limit = finiteFreshnessLimit(contract);
    if (limit !== undefined) {
      const checked = checkpointReuse(entryId, id, record, generatedAt, replayed, limit);
      reuse.push(checked.reuse);
      if (checked.warning !== undefined) warnings.push(checked.warning);
    }

    verification.push({
      id: evidence.verificationId,
      obligation: `node.${id}`,
      mandatory: terminalDependencies.has(id),
      verdict: "verified",
      evidence: [...evidence.factIds.values()].map(evidenceEntryRef),
    });
  }

  /* ── outputs ───────────────────────────────────────────────────────────── */

  // Preview envelope and terminal schema must agree; neither alone proves a coherent preview.
  const preview = result === undefined ? undefined : readRunPreviewResult(result);
  const support = workflowDryRunSupport(descriptor);
  const ordinaryRead = envelope.parent !== undefined && support.state === "unsupported" && support.reason === "no-transaction-node";
  if (preview !== undefined && (!envelope.dryRun || lifecycle.outcome !== "done")
    || envelope.dryRun && lifecycle.outcome === "done" && result !== undefined && preview === undefined && !ordinaryRead) {
    throw new Error(`run ${envelope.runId} has incompatible dry-run and terminal result authority`);
  }

  if (preview !== undefined && result !== undefined) {
    verification.push({
      id: terminalResultVerificationId,
      obligation: "completion.terminal-result",
      mandatory: true,

      verdict: "unknown",
      evidence: [],
    });

    warnings.push({
      id: entryId("warning", "dry-run-preview"), code: ErrorCodeSchema.parse("DRY_RUN_PREVIEW"),
      summary: previewWarningSummary(preview, retained?.warnings.find(row => row.code === "DRY_RUN_PREVIEW")?.summary),
      loadBearing: true, evidence: [],
    });
  } else if (result !== undefined && terminalEvidence === undefined) {
    const resultScope: EvidenceValueScope = { kind: "workflow-result", workflowId: descriptor.id };
    for (const leaf of evidenceLeaves(result.result.value)) {
      outputs.push({
        id: entryId("output", leaf.path),
        field: leaf.field,
        mandatory: true,
        source: {
          kind: "derived",
          evidence: [...derivedResultEvidence(result, byNode, terminalResultVerificationId)],
        },
        state: "satisfied",
        value: redactEvidenceLeaf(resultScope, leaf),
      });
    }
    verification.push({
      id: terminalResultVerificationId,
      obligation: "completion.terminal-result",
      mandatory: true,
      verdict: deriveTerminalDependencyDigest(result.dependencies) === result.dependencyDigest
        ? "verified"
        : "ambiguous",
      evidence: outputs.map(({ id }) => evidenceEntryRef(id)),
    });
  } else {
    verification.push({
      id: terminalResultVerificationId,
      obligation: "completion.terminal-result",
      mandatory: true,
      verdict: "absent",
      evidence: [],
    });
  }

  /* ── declared cross-source obligations ─────────────────────────────────── */

  for (const obligation of obligationsFor(descriptor.id)) {
    verification.push(evaluateObligation(obligation, {
      obligationId: entryId("verification", obligation.obligation),
      inputValues,
      resultFacts: outputs,
      resultValues: result !== undefined && terminalEvidence === undefined && preview === undefined ? new Map(evidenceLeaves(result.result.value).map(leaf => [leaf.path, leaf.value])) : new Map(),
      byNode,
    }));
  }

  warnings.push(...settlementWarnings(entryId, failure, omittedSteps, writes));

  /* ── verdict ───────────────────────────────────────────────────────────── */

  if (retained !== undefined) {
    // Mandatory flags describe the producer's declaration. Verdicts still use the recorded facts.
    const prior = new Map([...retained.observations, ...retained.verification].map(row => [String(row.id), row.mandatory]));
    for (const row of observations) row.mandatory = prior.get(row.id) ?? row.mandatory;
    for (const row of verification) {
      if (row.obligation !== "completion.terminal-result") row.mandatory = prior.get(row.id) ?? row.mandatory;
    }
  }

  const { confidence, result: receiptResult } = receiptVerdict(lifecycle.outcome, {
    input: inputFacts, observations, output: outputs, verification, warnings,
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

// Every observation or receipt reference must point to a row in this same receipt.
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

function previewWarningSummary(preview: RunPreviewResult, stored?: string): string {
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
  return issuedSummary !== undefined && issuedSummary === stored ? issuedSummary : currentSummary;
}

function receiptVerdict(outcome: string, { input, observations, output, verification, warnings }:
  Pick<ReceiptInput, "input" | "observations" | "output" | "verification" | "warnings">): Pick<RunEvidenceReceipt, "confidence" | "result"> {
  const facts = [...input, ...observations, ...output];
  const unresolvedMandatoryFact = facts.some((fact) => fact.mandatory && fact.state === "unresolved");
  const unresolvedMandatoryObligation = verification.some((entry) => (
    entry.mandatory && (entry.verdict === "unknown" || entry.verdict === "ambiguous")
  ));
  const absentMandatoryObligation = verification.some((entry) => entry.mandatory && entry.verdict === "absent");
  const loadBearingWarning = warnings.some(({ loadBearing }) => loadBearing);

  const confidence = unresolvedMandatoryFact || unresolvedMandatoryObligation || absentMandatoryObligation
    ? "unknown"
    : warnings.length > 0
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
          : "done-with-warnings";
  return { confidence, result: receiptResult };
}

function checkpointReuse(entryId: GateEvidenceInput["entryId"], id: string, record: RunCheckpointRecord,
  generatedAt: string, replayed: boolean, limit: number): { reuse: Reuse; warning?: Warning } {
  const verificationId = entryId("verification", `node.${id}`);
  const corrected = record.provenance.some(fact => fact.correctedAt !== undefined);
  const observedAtMs = record.provenance
    .map((fact) => Date.parse(fact.originalObservedAt))
    .filter((value) => Number.isFinite(value));
  const oldest = observedAtMs.length === 0 ? Date.parse(record.writtenAt) : Math.min(...observedAtMs);
  const ageMs = Math.max(0, Date.parse(generatedAt) - oldest);
  const reuse: Reuse = {
    id: entryId("reuse", id),
    kind: corrected ? "corrected" : replayed ? "checkpoint" : "fresh-live",
    source: evidenceEntryRef(verificationId),
    ageMs,
    freshnessLimitMs: limit,
  };
  if (!replayed || ageMs <= limit) return { reuse };
  return { reuse, warning: {
    id: entryId("warning", `stale-replay.${id}`),
    code: ErrorCodeSchema.parse("REPLAYED_FACT_OLDER_THAN_FRESHNESS_LIMIT"),
    summary: `node "${id}" replayed a checkpoint observed ${String(ageMs)}ms ago against a `
      + `${String(limit)}ms freshness limit; ref workflow-model §5.5's walk proved it feeds no commit `
      + "scheduled in this run, so it is recorded and not load-bearing",
    loadBearing: false,
    evidence: [evidenceEntryRef(verificationId)],
  } };
}

function settlementWarnings(entryId: GateEvidenceInput["entryId"], failure: FailureRecord | undefined,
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
  // Receipts name omitted step keys; operator-entered facts stay in run input.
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

  /* ── residual writes ───────────────────────────────────────────────────── */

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

type ProtectReceiptField = ReturnType<typeof createCanaryEvidenceRedactor>;

function protectReceiptFact(fact: Fact, protect: ProtectReceiptField): Fact {
  return fact.state === "satisfied" ? { ...fact, value: protect(fact.value) } : fact;
}

function protectReceiptAction(action: Action, protect: ProtectReceiptField): Action {
  return action.proved === undefined ? action : { ...action, proved: { ...action.proved, values: action.proved.values.map(protect) } };
}

function checkHistoricalReceipt(input: {
  readConfirmedWrite: ReadConfirmedWrite | undefined;
  receipt: RunEvidenceReceipt;
  run: RunRecord;
  result: RunResultRecord;
  receiptId: RunEvidenceReceipt["receiptId"];
  inputFacts: Fact[];
  protect: ProtectReceiptField;
  omittedSteps: readonly string[];
  checkpoints: readonly RunCheckpointRecord[];
  gates: readonly GateResultRecord[];
  writes: readonly ReceiptWriteEvidence[];
  failure?: FailureRecord;
}): void {
  const { receipt, run, result, receiptId, checkpoints, gates, writes, protect } = input;
  const { envelope, lifecycle } = run;
  const same = (left: unknown, right: unknown) => canonicalJsonStringify(left) === canonicalJsonStringify(right);
  if (lifecycle.state !== "terminal" || receipt.receiptId !== receiptId || receipt.runId !== envelope.runId
    || receipt.traceId !== envelope.traceId || receipt.workflowId !== envelope.workflow || receipt.attempt !== envelope.attempt
    || receipt.descriptorFingerprint !== envelope.contractFingerprint || receipt.configFingerprint !== envelope.configFingerprint
    || receipt.generatedAt !== lifecycle.endedAt || (receipt.retryOf.state === "present" ? receipt.retryOf.value : undefined) !== envelope.retryOf
    || (receipt.failure.state === "present" ? receipt.failure.value : undefined) !== input.failure?.failureId
    || (receipt.result === "failed") !== (lifecycle.outcome === "failed")
    || (receipt.result === "cancelled") !== (lifecycle.outcome !== "failed" && lifecycle.outcome !== "done")) {
    throw new Error("receipt-settlement-identity-mismatch");
  }
  const verdict = receiptVerdict(lifecycle.outcome, receipt);
  if (receipt.confidence !== verdict.confidence || receipt.result !== verdict.result) throw new Error("receipt-settlement-verdict-conflict");
  assertEvidenceRefsResolve(receipt);
  if (!same(receipt.input, input.inputFacts)) throw new Error("receipt-input-conflict");
  const preview = readRunPreviewResult(result);
  if (preview !== undefined && !envelope.dryRun) throw new Error("receipt-preview-conflict");
  const leaves = terminalEvidenceResult(result) === undefined && preview === undefined ? evidenceLeaves(result.result.value) : [];
  if (leaves.length !== receipt.output.length) throw new Error("receipt-output-conflict");
  const id = (kind: Parameters<typeof deriveEvidenceEntryId>[1], key: string) => deriveEvidenceEntryId(receiptId, kind, key);
  assertHistoricalNotRun(receipt, result, id);
  const outputRefs = result.dependencies.map(dep => evidenceEntryRef(id("verification", `node.${dep.nodeId}`)));
  const terminalCheck = receipt.verification.find(row => row.id === id("verification", "completion.terminal-result"));
  const previewWarning = receipt.warnings.find(row => row.id === id("warning", "dry-run-preview"));
  if (preview !== undefined && (previewWarning?.code !== "DRY_RUN_PREVIEW" || !previewWarning.loadBearing
    || previewWarning.summary !== previewWarningSummary(preview, previewWarning.summary))) throw new Error("receipt-preview-conflict");
  const expectedWarnings = settlementWarnings(id, input.failure, input.omittedSteps, writes);
  if (previewWarning !== undefined) expectedWarnings.push({ ...previewWarning, evidence: [] });
  const remainingReuse = new Map(receipt.reuse.map(row => [String(row.id), row]));
  const terminalVerdict = preview !== undefined ? "unknown" : lifecycle.outcome === "done" ? "verified" : "absent";
  if (terminalCheck?.obligation !== "completion.terminal-result" || !terminalCheck.mandatory
    || terminalCheck.verdict !== terminalVerdict || !same(terminalCheck.evidence, receipt.output.map(row => evidenceEntryRef(row.id)))
    || (preview !== undefined) !== (previewWarning !== undefined)) {
    throw new Error("receipt-terminal-result-conflict");
  }
  for (const leaf of leaves) {
    const fact = receipt.output.find(row => row.id === id("output", leaf.path));
    if (fact?.state !== "satisfied" || fact.field !== leaf.field || fact.source.kind !== "derived"
      || !same(fact.source.evidence, outputRefs.length ? outputRefs : [evidenceEntryRef(id("verification", "completion.terminal-result"))])
      || !same(fact.value, protect(redactEvidenceLeaf({ kind: "workflow-result", workflowId: envelope.workflow }, leaf)))) {
      throw new Error("receipt-output-conflict");
    }
  }

  const observations = new Map(receipt.observations.map(fact => [String(fact.id), fact]));
  const actions = new Map(receipt.actions.map(action => [action.id, action]));
  const checkObservation = (nodeId: string, leaf: EvidenceLeaf, scope: EvidenceValueScope, source: Fact["source"]) => {
    const factId = id("observation", `${nodeId}.${leaf.path}`), fact = observations.get(factId);
    if (fact?.state !== "satisfied" || fact.field !== leaf.field || !same(fact.source, source)
      || !same(fact.value, protect(redactEvidenceLeaf(scope, leaf)))) throw new Error(`receipt-observation-conflict: ${nodeId}`);
    observations.delete(factId);
  };
  const gateDecisions = new Map(receipt.decisions.filter(row => row.kind === "gate").map(row => [String(row.id), row]));
  const writeDecisions = new Map(receipt.decisions.filter(row => row.kind === "dedupe").map(row => [String(row.id), row]));
  const assertions = new Map(receipt.decisions.filter(row => row.kind === "assertion").map(row => [String(row.id), row]));
  for (const gate of gates) {
    const verificationId = id("verification", `node.${gate.nodeId}`);
    const issued = receipt.verification.find(row => row.id === verificationId);
    const facts: Fact[] = [], decisions: Decision[] = [], verification: Verification[] = [];
    emitGateEvidence({ stored: gate, nodeId: gate.nodeId, currentRunId: envelope.runId, workflowId: envelope.workflow,
      verificationId, mandatory: issued?.mandatory ?? false, declaredDetails: new Set(), entryId: id,
      evidence: { factIds: new Map(), values: new Map() }, observations: facts, decisions, verification, composition: receipt.composition });
    if (issued === undefined || !same(verification[0], issued)) throw new Error("receipt-gate-verification-conflict");
    for (const expected of decisions) {
      const recorded = gateDecisions.get(expected.id);
      if (recorded === undefined || !same(recorded, expected)) throw new Error("receipt-gate-decision-conflict");
      gateDecisions.delete(expected.id);
    }
    for (const expected of facts) {
      const recorded = observations.get(expected.id);
      if (recorded === undefined || !same(recorded, protectReceiptFact({ ...expected, mandatory: recorded.mandatory }, protect))) throw new Error("receipt-gate-fact-conflict");
      observations.delete(expected.id);
    }
  }
  if (gateDecisions.size !== 0) throw new Error("receipt-gate-decision-conflict");
  const nodeOrder = new Map(receipt.verification.flatMap((row, index) =>
    row.obligation.startsWith("node.") && row.id === id("verification", row.obligation)
      ? [[evidenceEntryRef(row.id), { id: row.id, index }] as const] : []));
  const terminalByNode = new Map(result.dependencies.map(dependency => [dependency.nodeId, dependency]));
  for (const nodeId of new Set(checkpoints.map(row => row.nodeId))) {
    const record = pickCheckpoint(checkpoints, nodeId, envelope, terminalByNode.get(nodeId));
    if (record === undefined) continue;
    const read = actions.get(id("action", `${nodeId}.read`)), commit = actions.get(id("action", `${nodeId}.commit`));
    const marker = receipt.verification.find(row => row.id === id("verification", `node.${nodeId}`));
    if (marker === undefined && read === undefined && commit === undefined && record.runId !== envelope.runId) continue;
    if (marker?.obligation !== `node.${nodeId}`) throw new Error("receipt-checkpoint-verification-missing");
    const reuse = remainingReuse.get(id("reuse", nodeId));
    const replayed = record.runId !== envelope.runId || record.attempt !== envelope.attempt
      || Number(record.claimGeneration) !== Number(run.claimGeneration);
    if (reuse !== undefined) {
      const checked = checkpointReuse(id, nodeId, record, lifecycle.endedAt, replayed, reuse.freshnessLimitMs);
      if (!same(checked.reuse, reuse) || record.assertion !== undefined) throw new Error("receipt-checkpoint-reuse-conflict");
      if (checked.warning !== undefined) expectedWarnings.push(checked.warning);
      remainingReuse.delete(reuse.id);
    }
    const fields = evidenceLeaves(commit === undefined ? record.output.value : transactionOutputValue(record));
    const asserted = record.assertion;
    const citations = fields.map(leaf => evidenceEntryRef(id("observation", `${nodeId}.${leaf.path}`)));
    if (marker.verdict !== (asserted === undefined ? "verified" : "present") || !same(marker.evidence, citations)) {
      throw new Error("receipt-checkpoint-verification-conflict");
    }
    if (asserted !== undefined && (read !== undefined || commit !== undefined
      || record.provenance.some(fact => fact.source !== "operator"))) throw new Error("receipt-assertion-conflict");
    if (asserted !== undefined) {
      const first = fields[0];
      const source = first === undefined ? undefined : observations.get(id("observation", `${nodeId}.${first.path}`))?.source;
      if (source?.kind !== "operator-assertion" || !input.omittedSteps.includes(asserted.step)) throw new Error("receipt-assertion-conflict");
      const decision = assertionDecision(id, nodeId, source.taskId, asserted, citations);
      const stored = assertions.get(decision.id);
      if (stored === undefined || !same(decision, stored)) throw new Error("receipt-assertion-decision-conflict");
      assertions.delete(decision.id);
      for (const leaf of fields) {
        checkObservation(nodeId, leaf, { kind: "task-output", taskId: source.taskId },
          { kind: "operator-assertion", taskId: source.taskId, step: asserted.step, assertedAt: asserted.assertedAt });
      }
      continue;
    }
    let declaredUpstream: readonly EvidenceEntryId[] | undefined;
    for (const leaf of fields) {
      const factId = id("observation", `${nodeId}.${leaf.path}`), fact = observations.get(factId);
      const action = commit ?? read;
      if (action === undefined || fact === undefined) throw new Error("receipt-checkpoint-action-missing");
      const superseded: Fact[] = [];
      const provenance = provenanceFor(record, commit === undefined ? leaf.path : `output.value.${leaf.path}`);
      if (provenance?.source === "derived" && provenance.correctedAt === undefined) {
        if (fact.source.kind !== "derived") throw new Error("receipt-checkpoint-source-conflict");
        const refs = fact.source.evidence;
        // The producer used one dependency list for every derived leaf, or cited the leaf itself at a root.
        const upstream = refs.length === 1 && refs[0] === evidenceEntryRef(factId) ? [] : refs.map(ref => {
          const source = nodeOrder.get(ref), target = nodeOrder.get(evidenceEntryRef(marker.id));
          if (source === undefined || target === undefined || source.index >= target.index) throw new Error("receipt-checkpoint-source-conflict");
          return source.id;
        });
        if (new Set(upstream).size !== upstream.length || (declaredUpstream !== undefined && !same(declaredUpstream, upstream))) {
          throw new Error("receipt-checkpoint-source-conflict");
        }
        declaredUpstream = upstream;
      }
      const expected = observationFact({ composition: receipt.composition, factId, entryId: id, nodeId, taskId: action.taskId,
        leaf, scope: { kind: "task-output", taskId: action.taskId }, provenance,
        replayed,
        checkpointFingerprint: deriveCheckpointOutputDigest(record.output), writtenAt: record.writtenAt, upstream: declaredUpstream ?? [],
        mandatory: fact.mandatory, supersededFacts: superseded });
      if (!same(fact, protectReceiptFact(expected, protect))) throw new Error(`receipt-checkpoint-fact-conflict: ${nodeId}`);
      observations.delete(factId);
      for (const old of superseded) {
        if (!same(old, observations.get(old.id))) throw new Error("receipt-superseded-fact-conflict");
        observations.delete(old.id);
      }
    }
    if (read !== undefined) {
      if (read.occurredAt !== record.writtenAt || read.writeState !== "not-attempted"
        || read.kind !== "external-read" && read.kind !== "local-projection") throw new Error("receipt-read-action-conflict");
      actions.delete(read.id);
    }
    if (commit !== undefined) {
      const outcome = recordedTransactionOutcome(record);
      const matching = writes.filter(({ intent }) => intent.taskId === commit.taskId && matchesReceiptWriteOwner(intent, envelope, outcome));
      const write = matching[0], prepare = actions.get(id("action", `${nodeId}.prepare`));
      if (write === undefined && outcome.disposition === "already-present") throw new ReceiptWriteCompletionAuthorityUnavailableError();
      if (matching.length !== 1 || write === undefined || prepare?.kind !== "prepare" || prepare.writeState !== "prepared"
        || prepare.occurredAt !== record.writtenAt || commit.proved === undefined) throw new Error("receipt-write-owner-conflict");
      const { intent } = write;
      const expected = commitActionOf({ id: commit.id, taskId: intent.taskId, occurredAt: record.writtenAt, write });
      expected.proved = retainedWriteProof({ intent, outcome, record, envelope, readConfirmedWrite: input.readConfirmedWrite });
      if (!same(commit, protectReceiptAction(expected, protect))) throw new Error("receipt-write-proof-conflict");
      for (const decision of transactionDecisions(id, nodeId, commit.id, outcome, intent)) {
        const recorded = receipt.decisions.find(row => row.id === decision.id);
        if (recorded === undefined || !same(recorded, decision)) throw new Error("receipt-write-decision-conflict");
        writeDecisions.delete(decision.id);
      }
      actions.delete(prepare.id);
      actions.delete(commit.id);
    }
  }
  if (remainingReuse.size !== 0) throw new Error("receipt-checkpoint-reuse-conflict");
  const recordedWarnings = new Map(receipt.warnings.map(row => [String(row.id), row]));
  if (expectedWarnings.length !== receipt.warnings.length || expectedWarnings.some(expected => {
    const recorded = recordedWarnings.get(expected.id);
    return recorded === undefined || !same(expected, recorded);
  })) throw new Error("receipt-warning-conflict");
  if (assertions.size !== 0) throw new Error("receipt-assertion-decision-conflict");
  if (writeDecisions.size !== 0) throw new Error("receipt-write-decision-conflict");
  if (observations.size || actions.size) throw new Error("receipt-evidence-owner-missing");
}

function assertHistoricalNotRun(receipt: RunEvidenceReceipt, result: RunResultRecord, id: GateEvidenceInput["entryId"]): void {
  for (const { state, nodeId } of result.dependencies) {
    if (state !== "not-run") continue;
    const marker = receipt.verification.find(row => row.id === id("verification", `node.${nodeId}`));
    const decision = receipt.decisions.find(row => row.id === id("decision", `not-run.${nodeId}`));
    if (marker?.obligation !== `node.${nodeId}` || marker.verdict !== "absent" || marker.mandatory
      || decision?.kind !== "branch" || decision.outcome !== "not-taken"
      || marker.evidence.length !== 1 || marker.evidence[0] !== evidenceEntryRef(decision.id)) {
      throw new Error(`receipt-not-run-conflict: ${nodeId}`);
    }
  }
}

/* ── persistence ─────────────────────────────────────────────────────────── */

/** What the ensure step needs from authority. Reads only, plus the one insert. */
export interface EvidenceReceiptStore {
  readonly readConfirmedWrite?: ReadConfirmedWrite;
  readonly schemaReader?: EvidenceSchemaReader;
  refreshedSettlementVersion?(runId: string): number | undefined;
  getRun(runId: string): unknown;
  getResult(runId: string): unknown;
  getFailure(failureId: string): unknown;
  listCheckpointsByRun(runId: string): readonly unknown[];
  listWritesByRun(runId: string): readonly ReceiptWriteEvidence[];

  listGateResultsByRun(runId: string): readonly unknown[];
  listContinuedGateResultsByRun?(runId: string): readonly unknown[];
  readonly listDelegationsByRun?: (runId: string, retained?: RunResultRecord) => readonly unknown[];
  readonly authenticateSnapshotApproval?: ReceiptBuildInput["authenticateSnapshotApproval"];
  findReceiptByRun(runId: string): unknown;
  insertReceipt(receipt: unknown): Readonly<{ state: "inserted" | "existing"; record: RunEvidenceReceipt }>;
}

export type EnsureReceiptOutcome = Readonly<{
  state: "derived" | "existing";
  receipt: RunEvidenceReceipt;
}>;

export function ensureRunEvidenceReceipt(
  store: EvidenceReceiptStore,
  descriptor: AnyWorkflowDescriptor,
  runId: string,
): EnsureReceiptOutcome {
  const run = RunRecordSchema.parse(store.getRun(runId));
  const { lifecycle } = run;
  if (lifecycle.state !== "terminal") {
    throw new Error(`run ${runId} is ${lifecycle.state}; only a terminal run has a receipt`);
  }
  if (lifecycle.outcome === "interrupted") throw new Error(`run ${runId} ended interrupted; recovery has not admitted a final receipt`);
  const existingRaw: unknown = store.findReceiptByRun(runId);
  const existing = existingRaw === undefined || existingRaw === null
    ? undefined
    : RunEvidenceReceiptSchema.parse(existingRaw);
  const result = store.getResult(runId);
  const citeDelegations = existing !== undefined || (lifecycle.outcome === "done" && run.envelope.continuation !== undefined);
  const composition = existing?.composition ?? LATEST_RECEIPT_COMPOSITION;
  const { receipt: derived } = deriveReceipt({
    ...(existing === undefined || store.readConfirmedWrite === undefined ? {} : { readConfirmedWrite: store.readConfirmedWrite }),
    ...(store.schemaReader === undefined ? {} : { schemaReader: store.schemaReader }),
    descriptor,
    run,
    result,
    ...(store.refreshedSettlementVersion === undefined ? {} : { settlementVersion: store.refreshedSettlementVersion(runId) }),
    ...(lifecycle.failureId === undefined ? {} : { failure: store.getFailure(lifecycle.failureId) }),
    checkpoints: store.listCheckpointsByRun(runId),
    writes: store.listWritesByRun(runId),
    gateResults: store.listGateResultsByRun(runId),
    continuedGateResults: store.listContinuedGateResultsByRun?.(runId),
    ...(store.listDelegationsByRun === undefined ? {} : { delegations: store.listDelegationsByRun(runId, citeDelegations ? RunResultRecordSchema.parse(result) : undefined) }),
    ...(store.authenticateSnapshotApproval === undefined ? {} : { authenticateSnapshotApproval: store.authenticateSnapshotApproval }),
  }, composition, existing);
  const stored = store.insertReceipt(derived);
  return Object.freeze({
    state: stored.state === "inserted" ? "derived" : "existing",
    receipt: stored.record,
  });
}



interface GateEvidenceInput {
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


function emitGateEvidence(input: GateEvidenceInput): void {
  const { stored, nodeId, entryId, evidence } = input;
  const snapshotDecision = findSnapshotApprovalDecision(input.workflowId, nodeId);
  if (snapshotDecision !== undefined) {
    if ("source" in stored) throw new OcrReviewRefusedError();
    const scope: EvidenceValueScope = { kind: "gate-result", workflowId: input.workflowId, gateId: stored.gateId };
    for (const leaf of evidenceLeaves(stored.result.value)) {
      const factId = entryId("observation", `${nodeId}.${leaf.path}`);
      evidence.factIds.set(leaf.path, factId);
      evidence.values.set(leaf.path, leaf.value);
      input.observations.push({ id: factId, field: leaf.field, mandatory: input.declaredDetails.has(`${nodeId}\u0000${leaf.path}`),
        source: { kind: "gate-result", gateId: stored.gateId, resolvedBy: stored.resolvedBy, resolvedAt: stored.resolvedAt },
        state: "satisfied", value: redactEvidenceLeaf(scope, leaf) });
    }
    const refs = [...evidence.factIds.values()].map(evidenceEntryRef);
    input.decisions.push({ id: entryId("decision", `gate.${nodeId}`), kind: "gate", outcome: "approved",
      reason: `An authenticated operator approved the selected OCR records at ${stored.resolvedAt}; the retained command, current snapshot and exact digest were verified.`,
      evidence: [evidenceEntryRef(input.verificationId), ...refs] });
    input.verification.push({ id: input.verificationId, obligation: `node.${nodeId}`, mandatory: input.mandatory,
      verdict: "verified", evidence: refs });
    return;
  }
  if ("source" in stored) {
    const factId = entryId("observation", `${nodeId}.sourceEvent`);
    input.observations.push({
      id: factId,
      field: "sourceEvent",
      mandatory: input.mandatory,
      source: {
        kind: "gate-source-event",
        gateId: stored.gateId,
        sourceKind: stored.source.kind,
        sourceId: stored.source.sourceId,
        eventId: stored.source.eventId,
        eventDigest: stored.source.eventDigest,
        correlationDigest: stored.source.correlationDigest,
        attempt: stored.source.attempt,
        resolvedAt: stored.resolvedAt,
      },
      state: "unresolved",
      reason: `source ${stored.source.sourceId} event ${stored.source.eventId} settled gate "${nodeId}"; `
        + "the source event is not a human decision, and this build has no declared semantic interpretation",
    });
    input.verification.push({
      id: input.verificationId,
      obligation: `node.${nodeId}`,
      mandatory: input.mandatory,
      verdict: "unknown",
      evidence: [evidenceEntryRef(factId)],
    });
    return;
  }
  const declaration = gateDecisionFor(input.workflowId, nodeId);
  const scope: EvidenceValueScope = {
    kind: "gate-result",
    workflowId: input.workflowId,
    gateId: stored.gateId,
  };
  const continued = stored.runId !== input.currentRunId;
  const source = continued ? {
    kind: "continued-gate-result" as const, sourceRunId: stored.runId, commandId: stored.commandId,
    gateId: stored.gateId, resolvedBy: stored.resolvedBy, resolvedAt: stored.resolvedAt,
  } : {
    kind: "gate-result" as const,
    gateId: stored.gateId,
    resolvedBy: stored.resolvedBy,
    resolvedAt: stored.resolvedAt,
  };

  const leaves = evidenceLeaves(stored.result.value);
  for (const leaf of leaves) {
    const factId = entryId("observation", `${nodeId}.${leaf.path}`);
    evidence.factIds.set(leaf.path, factId);
    evidence.values.set(leaf.path, leaf.value);
    input.observations.push({
      id: factId,
      field: leaf.field,
      mandatory: input.declaredDetails.has(`${nodeId}\u0000${leaf.path}`),
      source,
      state: "satisfied",
      value: redactEvidenceLeaf(scope, leaf),
    });
  }

  const decided = leaves.find((leaf) => leaf.path === declaration.decisionPath);
  if (decided === undefined) {
    throw new Error(
      `gate "${nodeId}" of ${input.workflowId} stored no leaf at the declared decision path `
      + `"${declaration.decisionPath}" (it stored: ${leaves.map((leaf) => leaf.path).join(", ")}); `
      + "the declaration and the gate's result schema disagree",
    );
  }
  const arm = gateDecisionArm(declaration, decided.value);
  const boundLeaf = declaration.boundEvidencePath === undefined
    ? undefined
    : leaves.find((leaf) => leaf.path === declaration.boundEvidencePath);
  // Bound-evidence leaves must be scalar values the operator can compare to the packet digest.
  if (boundLeaf !== undefined && typeof boundLeaf.value !== "string") {
    throw new Error(
      `gate "${nodeId}" of ${input.workflowId} declares "${String(declaration.boundEvidencePath)}" as its `
      + "bound evidence and stored a non-string there; a bound-evidence leaf "
      + "must be a single comparable identity",
    );
  }
  const projectedBound = typeof boundLeaf?.value === "string" ? boundLeaf.value : undefined;
  const decisionId = entryId("decision", `gate.${nodeId}`);
  input.decisions.push({
    id: decisionId,
    kind: "gate",
    outcome: arm.outcome,
    reason: `${arm.summary}: gate "${nodeId}" was resolved \`${arm.value}\` by `
      + `${stored.resolvedBy} at ${stored.resolvedAt} through command ${stored.commandId}`
      + (continued ? ` on source run ${stored.runId}, reused through this run's retained continuation` : "")
      + (projectedBound === undefined
        ? ""
        : `, bound to the identity evidence it was granted on `
          + `(${String(declaration.boundEvidencePath)} ${projectedBound})`)
      + ". The approver and the instant are authority's own fields on the gate result record, "
      + "written by the resolving command, not values the resolving payload claimed",
    evidence: [
      evidenceEntryRef(input.verificationId),
      ...[...evidence.factIds.values()].map(evidenceEntryRef),
    ],
  });

  input.verification.push({
    id: input.verificationId,
    obligation: `node.${nodeId}`,
    mandatory: input.mandatory,
    verdict: "verified",
    evidence: [...evidence.factIds.values()].map(evidenceEntryRef),
  });
}



interface AssertedEvidenceInput {
  readonly composition: ReceiptComposition;
  readonly assertion: NonNullable<RunCheckpointRecord["assertion"]>;
  readonly record: RunCheckpointRecord;
  readonly node: RuntimeFlowNode;
  readonly nodeId: string;
  readonly taskId: string;
  readonly scope: EvidenceValueScope;
  readonly declaredDetails: ReadonlySet<string>;
  readonly entryId: (kind: Parameters<typeof deriveEvidenceEntryId>[1], key: string) => EvidenceEntryId;
  readonly evidence: NodeEvidence;
  readonly omittedSteps: readonly string[];
  readonly runId: string;
  /** True when the terminal record cites this node as RESOLVED — a contradiction. */
  readonly citedResolved: boolean;
  readonly observations: Fact[];
  readonly decisions: Decision[];
  readonly verification: Verification[];
}

function assertionDecision(entryId: GateEvidenceInput["entryId"], nodeId: string, taskId: string,
  assertion: NonNullable<RunCheckpointRecord["assertion"]>, factRefs: readonly string[]): Decision {
  const decisionId = entryId("decision", `assertion.${nodeId}`);
  return {
    id: decisionId,
    kind: "assertion",
    outcome: "taken",
    reason: `node "${nodeId}" did not run: the operator omitted step "${assertion.step}" at start, and `
      + `${taskId}'s output was rebuilt at ${assertion.assertedAt} from the facts the operator typed for `
      + "that step. Every field below it is operator-asserted; none of it was observed in a live "
      + "system, and no write was made from this node",
    evidence: [evidenceEntryRef(entryId("verification", `node.${nodeId}`)), ...factRefs],
  };
}

// Operator assertions are present facts, never live-verified observations.
function emitAssertedNodeEvidence(input: AssertedEvidenceInput): void {
  const { assertion, record, node, nodeId, taskId, entryId, evidence } = input;
  if (node.kind !== "task") {
    throw new Error(
      `node "${nodeId}" (${node.kind}) of run ${input.runId} stores a checkpoint marked as an operator `
      + `assertion for step "${assertion.step}"; only a TASK node is ever asserted — a gate always runs `
      + "and a transaction in an omitted step never runs at all",
    );
  }

  if (input.citedResolved) {
    throw new Error(
      `run ${input.runId}'s terminal record cites node "${nodeId}" as resolved, and its checkpoint is `
      + `marked as an operator assertion for step "${assertion.step}"; a receipt may not call an asserted `
      + "value an observed one",
    );
  }
  if (!input.omittedSteps.includes(assertion.step)) {
    throw new Error(
      `run ${input.runId}'s checkpoint for node "${nodeId}" is asserted for step "${assertion.step}", `
      + `and its envelope omits ${input.omittedSteps.length === 0 ? "no step" : `only ${input.omittedSteps.join(", ")}`}; `
      + "an assertion whose step this run never omitted is not this run's assertion",
    );
  }
  const nonOperator = record.provenance.find((fact) => fact.source !== "operator");
  if (nonOperator !== undefined) {
    throw new Error(
      `run ${input.runId}'s asserted checkpoint for node "${nodeId}" carries a "${nonOperator.source}" `
      + `provenance row at field "${nonOperator.path}"; every leaf of an assertion is operator-sourced, `
      + "and a live or derived row inside one means the marker and the provenance disagree",
    );
  }

  const source = {
    kind: "operator-assertion" as const,
    taskId,
    step: assertion.step,
    assertedAt: assertion.assertedAt,
  };
  for (const leaf of evidenceLeaves(record.output.value)) {
    const factId = entryId("observation", `${nodeId}.${leaf.path}`);
    evidence.factIds.set(leaf.path, factId);
    evidence.values.set(leaf.path, leaf.value);
    input.observations.push({
      id: factId,
      field: leaf.field,
      mandatory: input.declaredDetails.has(`${nodeId}\u0000${leaf.path}`),
      source,
      state: "satisfied",
      value: redactEvidenceLeaf(input.scope, leaf),
    });
  }

  const factRefs = [...evidence.factIds.values()].map(evidenceEntryRef);
  input.decisions.push(assertionDecision(entryId, nodeId, taskId, assertion, factRefs));

  // Cite the facts, not the decision that cites this obligation; mutual citation would form a cycle.
  input.verification.push({
    id: evidence.verificationId,
    obligation: `node.${nodeId}`,
    mandatory: true,
    verdict: "present",
    evidence: factRefs,
  });
}

/* ── fact construction ───────────────────────────────────────────────────── */

interface ObservationFactInput {
  readonly composition: ReceiptComposition;
  readonly factId: EvidenceEntryId;
  readonly entryId: (kind: Parameters<typeof deriveEvidenceEntryId>[1], key: string) => EvidenceEntryId;
  readonly nodeId: string;
  readonly taskId: string;
  readonly leaf: EvidenceLeaf;
  readonly scope: EvidenceValueScope;
  readonly provenance?: FactProvenance;
  readonly replayed: boolean;
  readonly checkpointFingerprint: string;
  readonly writtenAt: string;
  readonly upstream: readonly EvidenceEntryId[];
  readonly mandatory: boolean;

  readonly supersededFacts: Fact[];
}

function observationFact(input: ObservationFactInput): Fact {
  const {
    factId, entryId, nodeId, taskId, leaf, scope, provenance, replayed, checkpointFingerprint, writtenAt,
  } = input;
  const value = redactEvidenceLeaf(scope, leaf);
  const base = { id: factId, field: leaf.field, mandatory: input.mandatory, state: "satisfied" as const, value };

  if (provenance === undefined) {
    // Without provenance, observation time stays unknown; the checkpoint still supplies source identity.
    return {
      id: factId,
      field: leaf.field,
      mandatory: input.mandatory,
      source: { kind: "checkpoint", taskId, checkpointFingerprint, observedAt: writtenAt },
      state: "unresolved",
      reason: `node "${nodeId}" stored no provenance row for output field "${leaf.path}", so the `
        + "instant this value was observed is not recoverable from authority",
    };
  }

  if (provenance.correctedAt !== undefined) {
    const supersededId = entryId("observation", `${nodeId}.${leaf.path}#superseded`);
    input.supersededFacts.push({
      id: supersededId,
      field: leaf.field,
      mandatory: false,
      source: {
        kind: "checkpoint",
        taskId,
        checkpointFingerprint,
        observedAt: provenance.supersedes ?? provenance.originalObservedAt,
      },
      state: "unresolved",
      reason: `superseded by an operator correction at ${provenance.correctedAt}; the checkpoint `
        + "retains only the corrected value, so the pre-correction value is not in authority",
    });
    return { ...base, source: { kind: "operator-correction", supersedes: supersededId } };
  }


  if (provenance.source === "operator") {
    throw new Error(
      `node "${nodeId}" stored an operator-sourced provenance row for output field "${leaf.path}" that is `
      + "not an operator correction; only an operator assertion writes one, and an asserted checkpoint's facts "
      + "are emitted from its assertion, never as an observation",
    );
  }

  if (provenance.source === "derived") {
    const evidence: string[] = input.upstream.map(evidenceEntryRef);
    return {
      ...base,
      source: {
        kind: "derived",
        evidence: evidence.length > 0 ? evidence : [evidenceEntryRef(factId)],
      },
    };
  }

  return replayed
    ? { ...base, source: { kind: "checkpoint", taskId, checkpointFingerprint, observedAt: provenance.observedAt } }
    : { ...base, source: { kind: "system", taskId, observedAt: provenance.observedAt } };
}

function derivedResultEvidence(
  result: RunResultRecord,
  byNode: ReadonlyMap<string, NodeEvidence>,
  fallback: EvidenceEntryId,
): readonly string[] {
  const refs = result.dependencies
    .map((dependency) => byNode.get(String(dependency.nodeId))?.verificationId)
    .filter((value): value is EvidenceEntryId => value !== undefined)
    .map(evidenceEntryRef);
  return refs.length > 0 ? refs : [evidenceEntryRef(fallback)];
}

/* ── write actions ───────────────────────────────────────────────────────── */

function commitActionOf(input: Readonly<{
  id: EvidenceEntryId;
  taskId: string;
  occurredAt: string;
  write?: ReceiptWriteEvidence;
}>): Action {
  const intent = input.write?.intent;
  if (intent === undefined) {
    // A checkpoint without supplied durable intent supports committed, never an invented filed proof.
    return {
      id: input.id, taskId: input.taskId, kind: "commit", writeState: "committed", occurredAt: input.occurredAt,
    };
  }
  if (intent.status === "committed") {
    return {
      id: input.id,
      taskId: input.taskId,
      kind: "commit",
      writeState: "verified",
      proofRef: intent.bindingProof.proofId,
      occurredAt: intent.confirmedAt,
    };
  }
  if (intent.status === "observed-present") {
    return {
      id: input.id, taskId: input.taskId, kind: "commit", writeState: "committed", occurredAt: intent.observedAt,
    };
  }
  if (intent.status === "attempting") {
    return {
      id: input.id,
      taskId: input.taskId,
      kind: "commit",
      writeState: "attempting",
      proofRef: intent.bindingProof.proofId,
      occurredAt: intent.fencedAt,
    };
  }
  return {
    id: input.id,
    taskId: input.taskId,
    kind: "commit",
    writeState: "unknown",
    proofRef: intent.bindingProof.proofId,
    occurredAt: intent.updatedAt,
  };
}

function subjectReason(intent: WriteIntentRecord): string {
  if (intent.status === "observed-present") {
    return `the permanent ${intent.system} ${idempotencyKeyDigestReference(intent.idempotencyKeyDigest, false)} was already satisfied and `
      + "observed present; this run bound no fresh subject because it performed no write";
  }
  const proof = intent.bindingProof;
  if (proof.kind === "unscoped") {
    return `the commit is a reviewed subjectless write (${proof.reviewedReasonId}) observed on page `
      + `state ${proof.pageStateId} at ${proof.observedAt}`;
  }
  const observed = proof.observed;
  const shown = observed.kind === "person"
    ? `${observed.identifierKind} ending "${observed.displaySuffix}"`
    : observed.kind === "artifact"
      ? `artifact ${observed.artifactId}`
      : `catalog key ${observed.catalogKey}`;
  return `the page displayed ${shown} (binding digest ${observed.bindingDigest}) on page state `
    + `${proof.pageStateId} at ${proof.observedAt}, observed after prepare and before the fence at `
    + `${proof.afterPrepareSpanPath}, and it matched the expected subject exactly`;
}

/* ── declared obligations ────────────────────────────────────────────────── */

interface ObligationContext {
  readonly obligationId: EvidenceEntryId;
  readonly inputValues: ReadonlyMap<string, unknown>;
  readonly resultValues: ReadonlyMap<string, unknown>;
  readonly resultFacts: readonly Fact[];
  readonly byNode: ReadonlyMap<string, NodeEvidence>;
}

interface ResolvedObligationSource {
  readonly source: EvidenceObligationSource;
  readonly value: unknown;
  readonly ref?: string;
}

function resolveSource(
  source: EvidenceObligationSource,
  context: ObligationContext,
): ResolvedObligationSource | undefined {
  if (source.kind === "workflow-result") {
    if (!context.resultValues.has(source.path)) return undefined;
    const index = [...context.resultValues.keys()].indexOf(source.path);
    const fact = context.resultFacts[index];
    return { source, value: context.resultValues.get(source.path), ...(fact === undefined ? {} : { ref: evidenceEntryRef(fact.id) }) };
  }
  if (source.kind === "workflow-input") {
    if (!context.inputValues.has(source.path)) return undefined;
    return { source, value: context.inputValues.get(source.path) };
  }
  const node = context.byNode.get(String(source.nodeId));
  if (node === undefined) return undefined;
  let path = String(source.path);
  let value = node.values.get(path);
  if (!node.values.has(path)) {
    const parts = path.split(".");
    path = parts.shift() ?? "";
    value = node.values.get(path);
    for (const part of parts) {
      if (value === null || typeof value !== "object") return undefined;
      value = Array.isArray(value) ? value[Number(part)] : (value as Record<string, unknown>)[part];
    }
    if (value === undefined) return undefined;
  }
  const factId = node.factIds.get(path);
  return {
    source,
    value,
    ...(factId === undefined ? {} : { ref: evidenceEntryRef(factId) }),
  };
}

function evaluateObligation(obligation: EvidenceObligation, context: ObligationContext): Verification {
  const resolved = obligation.sources
    .map((source) => resolveSource(source, context))
    .filter((entry): entry is ResolvedObligationSource => entry !== undefined);
  const evidence = resolved
    .map((entry) => entry.ref)
    .filter((ref): ref is string => ref !== undefined);

  if (obligation.rule === "equals-literal") {
    const [only] = resolved;
    if (only === undefined) {
      return {
        id: context.obligationId,
        obligation: obligation.obligation,
        mandatory: obligation.mandatory,
        verdict: "absent",
        evidence: [],
      };
    }
    return {
      id: context.obligationId,
      obligation: obligation.obligation,
      mandatory: obligation.mandatory,
      verdict: only.value === obligation.literal ? "verified" : "ambiguous",
      evidence,
    };
  }

  if (resolved.length === 0) {
    return {
      id: context.obligationId,
      obligation: obligation.obligation,
      mandatory: obligation.mandatory,
      verdict: "absent",
      evidence: [],
    };
  }
  if (resolved.length !== obligation.sources.length || resolved.some(entry => entry.value === null)) {
    // ONE side is not agreement. Reporting `verified` here would be exactly the
    // silent-shrink this whole program forbids.
    return {
      id: context.obligationId,
      obligation: obligation.obligation,
      mandatory: obligation.mandatory,
      verdict: "unknown",
      evidence,
    };
  }
  const canonical = resolved.map((entry) => canonicalJsonStringify(entry.value));
  const agree = canonical.every((value) => value === canonical[0]);
  return {
    id: context.obligationId,
    obligation: obligation.obligation,
    mandatory: obligation.mandatory,
    verdict: agree ? "verified" : "ambiguous",
    evidence: evidence.length > 0 ? evidence : [],
  };
}
