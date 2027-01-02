import type { EvidenceSchemaReader } from "../../../models/storage/evidence-schema-admission.js";
import { publicTransactionKeyDigest } from "../../../models/write-safety/protected-input.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { AnyCommitTaskContract } from "../../../models/task/task-contract.js";
import { evidenceLeaves, redactEvidenceLeaf, type EvidenceValueScope } from "../../../models/trust/evidence-classification.js";
import { evidenceEntryRef } from "../../../models/trust/evidence-identity.js";
import { ActionWriteProofSchema, RunEvidenceReceiptSchema, type ActionWriteProof } from "../../../models/trust/evidence.js";
import { SchemaBoundCanonicalValueSchema, deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { RunCheckpointRecordSchema, checkpointRecordKey, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import type { EvidenceEntryId } from "../../../rules/identity/ids.js";
import { idempotencyKeyDigestReference } from "../../../rules/redaction/redaction.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { TransactionOutcomeSchema, type TransactionOutcome, type WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import { assertRetainedReceiptDependencies } from "../../runtime/writes/receipt-derivation-binding.js";
import { ReceiptWriteCompletionAuthorityUnavailableError, findReceiptWriteByTask, matchesReceiptWriteOwner, readReusedReceiptWrite, type ReadConfirmedWrite, type ReceiptComposition } from "./receipt-persistence.js";
import type { Decision, Action, GateEvidenceInput } from "./receipt-entries.js";
import type { TaskRow } from "./receipt-nodes.js";

export function transactionOutputValue(record: RunCheckpointRecord): unknown {
  return SchemaBoundCanonicalValueSchema.parse(recordedTransactionOutcome(record).output).value;
}

export function recordedTransactionOutcome(record: RunCheckpointRecord): TransactionOutcome {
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

type RetainedProof = {
  intent: WriteIntentRecord;
  outcome: TransactionOutcome;
  record: RunCheckpointRecord;
  envelope: RunRecord["envelope"];
  readConfirmedWrite: ReadConfirmedWrite | undefined;
  reusedPublication: ReturnType<ReadConfirmedWrite>;
  declaredCompletion?: ActionWriteProof["completion"];
};

export function retainedWriteProof(input: RetainedProof): ActionWriteProof {
  const { intent, outcome, envelope } = input;
  if (input.reusedPublication === undefined && !matchesReceiptWriteOwner(intent, envelope, outcome)) throw new Error("receipt-write-owner-conflict");
  if (intent.status === "observed-present" && outcome.disposition !== "already-present") throw new Error("receipt-write-proof-conflict");
  const durable = intent.status === "committed" ? intent.completionProof : intent.status === "observed-present" ? intent.observedProof : undefined;
  if (durable !== undefined && canonicalJsonStringify(durable) !== canonicalJsonStringify(outcome.proof)) {
    throw new Error("receipt-write-proof-conflict");
  }
  const publication = confirmedPublication(input);
  if (publication === undefined) return unpublishedProof(input);
  const { ledger, checkpoint } = publication;
  const published = recordedTransactionOutcome(checkpoint);
  verifyLedger(intent, envelope, ledger);
  verifyPublishedCheckpoint(input, publication, published);
  const proved = writeProofFromOutcome(intent.taskId, ledger.completionKind, outcome, intent);
  return ledger.proofSource === "operator-attestation" ? { ...proved, proofSource: ledger.proofSource } : proved;
}

type Publication = NonNullable<ReturnType<ReadConfirmedWrite>>;

function unpublishedProof({ intent, outcome, declaredCompletion, envelope }: RetainedProof) {
  if (outcome.disposition === "committed" || declaredCompletion === undefined
    || (intent.status === "committed" && (intent.runId !== envelope.runId || intent.runAttempt !== envelope.attempt))) {
    throw new ReceiptWriteCompletionAuthorityUnavailableError();
  }
  return writeProofFromOutcome(intent.taskId, declaredCompletion, outcome, intent);
}

function verifyLedger(intent: WriteIntentRecord, envelope: RunRecord["envelope"], ledger: Publication["ledger"]) {
  if (intent.status !== "committed" || ledger.runId !== intent.runId || ledger.attempt !== intent.runAttempt
    || ledger.workflowId !== intent.workflowId || ledger.itemId !== intent.itemId || ledger.system !== intent.system
    || ledger.idempotencyKey !== intent.idempotencyKey || ledger.idempotencyKeyDigest !== intent.idempotencyKeyDigest
    || ledger.writeIntentId !== intent.writeIntentId || ledger.intentGeneration !== intent.generation
    || ledger.bindingProofDigest !== intent.bindingProofDigest || ledger.fencedAt !== intent.fencedAt
    || ledger.confirmedAt !== intent.confirmedAt || traceConflict(ledger, envelope)) {
    throw new Error("receipt-write-publication-conflict");
  }
}

function traceConflict(ledger: Publication["ledger"], envelope: RunRecord["envelope"]) {
  return ledger.runId === envelope.runId && ledger.traceId !== envelope.traceId;
}

function verifyPublishedCheckpoint({ outcome, record }: RetainedProof, { ledger, checkpoint }: Publication, published: TransactionOutcome) {
  if (checkpoint.runId !== ledger.runId || checkpoint.attempt !== ledger.attempt || checkpoint.workflowId !== ledger.workflowId
    || checkpoint.itemId !== ledger.itemId || checkpoint.writtenAt !== ledger.confirmedAt
    || published.disposition !== "committed" || published.proofSource !== ledger.proofSource || published.confirmedAt !== ledger.confirmedAt
    || canonicalJsonStringify(ledger.proof) !== canonicalJsonStringify(outcome.proof)
    || canonicalJsonStringify(published.proof) !== canonicalJsonStringify(ledger.proof)
    || (outcome.disposition === "committed" ? canonicalJsonStringify(checkpoint) !== canonicalJsonStringify(record)
      : Date.parse(ledger.confirmedAt) > Date.parse(outcome.observedAt))) throw new Error("receipt-write-publication-conflict");
}

export function transactionDecisions(entryId: GateEvidenceInput["entryId"], nodeId: string, { actionId, outcome, intent, operatorConfirmed }:
  { actionId: string; outcome: TransactionOutcome; intent?: WriteIntentRecord; operatorConfirmed: boolean }): Decision[] {
  const evidence = [evidenceEntryRef(actionId)];
  const decisions: Decision[] = [{
    id: entryId("decision", `dedupe.${nodeId}`),
    kind: "dedupe", outcome: outcome.disposition === "committed" ? "taken" : "not-taken",
    reason: operatorConfirmed
      ? outcome.disposition === "committed"
        ? "The operator confirmed this write saved. Relay read one matching record."
        : "This run reused an earlier operator confirmation and submitted nothing."
      : outcome.disposition === "committed"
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

export function commitActionOf(input: Readonly<{
  id: EvidenceEntryId;
  taskId: string;
  occurredAt: string;
  intent?: WriteIntentRecord;
}>): Action {
  const { intent } = input;
  if (intent === undefined) {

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

function observedWrite(context: TaskRow, node: Extract<RuntimeFlowNode, { kind: "transaction" }>, outcome: TransactionOutcome) {
  const { record, input, byNode, admittedGateResults } = context;
  if (outcome.disposition !== "already-present" || input.readObservedWrite === undefined) return undefined;
  const checkpoints = new Map<string, RunCheckpointRecord>();
  for (const [id, evidence] of byNode) {
    if (evidence.record !== undefined) checkpoints.set(id, evidence.record);
  }
  const intent = input.readObservedWrite({ node, checkpoint: record, checkpoints, gates: admittedGateResults });
  return { intent };
}

export function transactionAction(context: TaskRow, node: Extract<RuntimeFlowNode, { kind: "transaction" }>) {
  const { record, input, contract, writes, envelope, id, actions, entryId, decisions } = context;
  const occurredAt = record.writtenAt;
  const outcome = recordedTransactionOutcome(record);
  const reused = readReusedReceiptWrite(input.readReusedWrite, record, contract.id);
  const write = reused ?? findReceiptWriteByTask(writes, envelope.runId, id, contract.id) ?? observedWrite(context, node, outcome);
  actions.push({
    id: entryId("action", `${id}.prepare`),
    taskId: node.prepare.uses.id,
    kind: "prepare",
    writeState: "prepared",
    occurredAt,
  });
  const actionId = entryId("action", `${id}.commit`);
  const commitAction = commitActionOf({
    id: actionId, taskId: contract.id, occurredAt, intent: write?.intent,
  });
  commitAction.proved = transactionActionProof(context, node, outcome, { intent: write?.intent, reusedPublication: reused?.publication });
  const operatorConfirmed = commitAction.proved.proofSource === "operator-attestation";
  if (operatorConfirmed) commitAction.writeState = "operator-confirmed";
  actions.push(commitAction);
  decisions.push(...transactionDecisions(entryId, id, { actionId: commitAction.id, outcome, intent: write?.intent, operatorConfirmed }));
  return operatorConfirmed ? actionId : undefined;
}

function transactionActionProof(context: TaskRow, node: Extract<RuntimeFlowNode, { kind: "transaction" }>, outcome: TransactionOutcome,
  { intent, reusedPublication }: { intent: WriteIntentRecord | undefined; reusedPublication: Publication | undefined }) {
  const { record, input, envelope, descriptor, retained, bindingInput, result, composition } = context;
  const descriptorDrifted = descriptor.contractFingerprint !== envelope.contractFingerprint;
  if (intent !== undefined && needsRetainedProof(intent, reusedPublication !== undefined, retained !== undefined)) {
    const rule = node.commit.uses.writeSafety.completion;
    const sameRule = !descriptorDrifted && outcome.proof.schemaHash === deriveSchemaHash(rule.proofSchema, "output");
    if (!sameRule || reusedPublication !== undefined) assertRetainedReceiptDependencies(bindingInput, result);
    return retainedWriteProof({ intent, outcome, record, envelope,
      readConfirmedWrite: input.readConfirmedWrite, reusedPublication,
      ...(sameRule ? { declaredCompletion: rule.kind } : {}) });
  }
  if (retained !== undefined && outcome.disposition === "already-present") {
    throw new ReceiptWriteCompletionAuthorityUnavailableError();
  }
  return deriveActionWriteProof({
    ...(input.schemaReader === undefined ? {} : { schemaReader: input.schemaReader }),
    composition, commitContract: node.commit.uses, record, intent,
  });
}

function needsRetainedProof(intent: WriteIntentRecord, reused: boolean, retained: boolean) {
  return (reused || retained) && (intent.status === "committed" || intent.status === "observed-present");
}

function confirmedPublication(input: RetainedProof) {
  const { intent, outcome } = input;
  return input.reusedPublication ?? (intent.status === "committed" && outcome.proofSource !== "live-probe"
    ? input.readConfirmedWrite?.(intent.writeIntentId) : undefined);
}
