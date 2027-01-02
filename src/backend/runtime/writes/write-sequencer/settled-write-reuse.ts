import { validateConfirmationPublication } from "../../../../models/events/confirmed-operation.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { AnyCommitTaskContract } from "../../../../models/task/task-contract.js";
import { deriveSchemaHash } from "../../../../models/validation/schema-bound-value.js";
import { hasProtectedTransactionInput } from "../../../../models/write-safety/protected-input.js";
import { checkpointRecordKey, type RunCheckpointRecord } from "../../../../models/workflow/checkpoint.js";
import type { BrowserSystemId } from "../../../../rules/identity/ids.js";
import { idempotencyKeyDigestReference } from "../../../../rules/redaction/redaction.js";
import { canonicalJsonStringify, JsonValueSchema } from "../../../../rules/validation/canonical-json.js";
import { TransactionOutcomeSchema, type TransactionOutcome, type WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import { taskImplFingerprint } from "../../../../workflow-kit/fingerprints.js";
import { refuseStoppedRun } from "../../../runs/lifecycle/run-record-service.js";
import { checksRetryableSaves, readEarlierSave, type WriteSequencerContext } from "../../execution/run-execution-write.js";
import { parseMatchingProof, type createTransactionProbe } from "./transaction-probe.js";
import { TRANSACTION_OUTCOME_SCHEMA_HASH } from "./write-commit.js";
import { requireEarlierSavesSettled, type WriteSequencerDependencies } from "./write-sequencer-ports.js";
import type { createWriteSettlement } from "./write-settlement.js";

type ReuseDeps = { readonly authority: Pick<WriteSequencerDependencies["authority"], "authority" | "runLifecycle"> };
type ReuseServices = Readonly<{
  probe: Pick<ReturnType<typeof createTransactionProbe>, "requireCurrentPresence">;
  settlement: Pick<ReturnType<typeof createWriteSettlement>, "settleAlreadyPresent">;
}>;

type ReuseInput = Readonly<{
  context: WriteSequencerContext;
  commitContract: AnyCommitTaskContract;
  commitInput: unknown;
}>;

type SettledIntent = Extract<WriteIntentRecord, { status: "committed" | "observed-present" }>;
type RetainedEffectInput = ReuseInput & Readonly<{ durable: SettledIntent }>;
type CheckpointReplayInput = ReuseInput & Readonly<{
  stored: RunCheckpointRecord;
  envelope: RunRecord["envelope"];
  system: BrowserSystemId;
  key: string;
  keyDigest: string;
}>;

async function reuseDurableIntent(deps: ReuseDeps, services: ReuseServices, input: RetainedEffectInput): Promise<unknown> {
  const { context, commitContract, commitInput, durable } = input;
  const completion = commitContract.writeSafety.completion;
  const proofSchemaHash = deriveSchemaHash(completion.proofSchema, "output");
  const stored = durable.status === "committed" ? durable.completionProof : durable.observedProof;
  if ((deps.authority.runLifecycle?.evidenceSchemaHash({ kind: "write-proof", id: durable.writeIntentId, generation: durable.generation }, durable, stored.schemaHash, proofSchemaHash) ?? stored.schemaHash) !== proofSchemaHash) {
    throw new Error(
      `write intent ${durable.writeIntentId} retains proof bound to schema ${stored.schemaHash.slice(0, 12)}…, `
      + `but ${commitContract.id} currently requires ${proofSchemaHash.slice(0, 12)}…; refusing to reuse drifted proof`,
    );
  }
  const proof = parseMatchingProof(input, stored.value, durable);
  const outputRaw: unknown = Reflect.apply(completion.outputFromProof, undefined, [proof]);
  const outputValue = JsonValueSchema.parse(commitContract.output.parse(outputRaw));
  await services.probe.requireCurrentPresence({ context, commitContract, commitInput, durable });
  return services.settlement.settleAlreadyPresent({
    context,
    commitContract,
    proofSource: "durable-intent",
    proofValue: JsonValueSchema.parse(proof),
    outputValue,
    ...(durable.status === "committed" ? { reusedIntentId: durable.writeIntentId } : {}),
  });
}

function assertSettlementIdentity(input: CheckpointReplayInput, intent: WriteIntentRecord) {
  const { stored, commitContract, system, key, keyDigest, context } = input;
  if (intent.taskId !== commitContract.id || intent.system !== system || intent.idempotencyKey !== key
    || intent.idempotencyKeyDigest !== keyDigest || stored.nodeId !== context.node.id) {
    throw new Error("Transaction checkpoint publication identity changed");
  }
}

function checkPublication(deps: ReuseDeps, stored: RunCheckpointRecord, intent: WriteIntentRecord, disposition: TransactionOutcome["disposition"]) {
  const link = stored.output.reusedWrite;
  if (intent.status !== "committed") {
    if (disposition !== "already-present" || link !== undefined) throw new Error("Missing committed write publication");
    return;
  }
  const storedPublication = readEarlierSave(intent.taskId, () => deps.authority.authority.writeIntents.getPublication(intent.writeIntentId));
  const publication = validateConfirmationPublication(intent, storedPublication);
  if (disposition === "committed") {
    if (canonicalJsonStringify(publication.checkpoint) !== canonicalJsonStringify(stored)) {
      throw new Error("Transaction checkpoint disagrees with its confirmation publication");
    }
  } else if (link?.writeIntentId !== intent.writeIntentId || link.publicationEventId !== publication.timeline.eventId
    || stored.runId === intent.runId && stored.nodeId === publication.checkpoint.nodeId) {
    throw new Error("Reused write publication changed");
  }
}

function ownsCheckpoint({ stored, envelope }: CheckpointReplayInput) {
  return stored.runId === envelope.runId || envelope.continuation?.checkpoints.some(reference =>
    reference.runId === stored.runId && reference.nodeId === stored.nodeId
    && reference.attempt === stored.attempt && reference.claimGeneration === stored.claimGeneration) === true;
}

function checkpointIntent(deps: ReuseDeps, input: CheckpointReplayInput) {
  const { context, commitContract, stored, system, key, keyDigest } = input;
  assertNoCheckpointDrift(context, commitContract, stored);
  const durable = readEarlierSave(commitContract.id, () => deps.authority.authority.writeIntents.findByPermanentKey(system, key));
  const reference = idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run));
  const owned = ownsCheckpoint(input);
  if (durable === undefined) {
    if (!owned && !context.dryRun && checksRetryableSaves(context.node)) requireEarlierSavesSettled(deps.authority.authority, context);
    throw new Error(
      `transaction node "${context.node.id}" holds a completed settlement, but the fresh facts derive ${reference}, `
      + "which names no permanent write intent; refusing to relabel a completed external write as the consequence "
      + "of new facts",
    );
  }
  if (durable.status !== "committed" && durable.status !== "observed-present") {
    throw new Error(
      `transaction node "${context.node.id}" holds a completed settlement, but the fresh facts derive ${reference}, `
      + `whose permanent intent ${durable.writeIntentId} is ${durable.status}; an unfinished write follows the `
      + "recovery-probe path under its own run and is never reused as this node's settlement",
    );
  }
  return { durable, owned, reference };
}

function intentMatchingCheckpoint(deps: ReuseDeps, input: CheckpointReplayInput) {
  const { commitContract, stored, context } = input;
  const { durable, owned, reference } = checkpointIntent(deps, input);
  const decode = () => TransactionOutcomeSchema.parse(stored.output.value);
  const outcome = owned ? decode() : readEarlierSave(commitContract.id, decode, durable.writeIntentId);
  const durableProof = durable.status === "committed" ? durable.completionProof : durable.observedProof;
  const expectedProofHash = deriveSchemaHash(commitContract.writeSafety.completion.proofSchema, "output");
  const durableHash = deps.authority.runLifecycle?.evidenceSchemaHash({ kind: "write-proof", id: durable.writeIntentId, generation: durable.generation }, durable, durableProof.schemaHash, expectedProofHash) ?? durableProof.schemaHash;
  const outcomeHash = deps.authority.runLifecycle?.evidenceSchemaHash({ kind: "checkpoint-proof", id: checkpointRecordKey(stored) }, stored, outcome.proof.schemaHash, expectedProofHash) ?? outcome.proof.schemaHash;
  if (durableHash !== expectedProofHash || outcomeHash !== expectedProofHash
    || canonicalJsonStringify({ ...durableProof, schemaHash: durableHash }) !== canonicalJsonStringify({ ...outcome.proof, schemaHash: outcomeHash })) {
    throw new Error(
      `transaction node "${context.node.id}" holds a completed settlement whose proof is not the proof of the `
      + `write the fresh facts address (${reference}); refusing to relabel a completed external write as the `
      + "consequence of new facts",
    );
  }
  assertSettlementIdentity(input, durable);
  return { intent: durable, outcome, owned };
}

function assertNoCheckpointDrift(
  context: WriteSequencerContext,
  commitContract: AnyCommitTaskContract,
  stored: RunCheckpointRecord,
): void {
  if (stored.descriptorVersion !== context.descriptor.version
    || stored.contractFingerprint !== context.descriptor.contractFingerprint
    || stored.implFingerprint !== taskImplFingerprint(commitContract)
    || stored.output.schemaHash !== TRANSACTION_OUTCOME_SCHEMA_HASH) {
    throw new Error(
      `transaction node "${context.node.id}" has a stored outcome from a drifted descriptor/impl; `
      + "a transaction checkpoint never replays across contract drift and never re-clicks — resolve the drift first",
    );
  }
}

function replayCheckpoint(
  deps: ReuseDeps,
  input: CheckpointReplayInput,
  { intent, outcome, owned }: ReturnType<typeof intentMatchingCheckpoint>,
): unknown {
  const { context, commitContract, stored } = input;
  assertNoCheckpointDrift(context, commitContract, stored);
  const completion = commitContract.writeSafety.completion;
  const proofSchemaHash = deriveSchemaHash(completion.proofSchema, "output");
  if ((deps.authority.runLifecycle?.evidenceSchemaHash({ kind: "checkpoint-proof", id: checkpointRecordKey(stored) }, stored, outcome.proof.schemaHash, proofSchemaHash) ?? outcome.proof.schemaHash) !== proofSchemaHash) {
    throw new Error(
      `transaction node "${context.node.id}" stored proof is bound to a different proof schema; refusing to replay`,
    );
  }
  if ((deps.authority.runLifecycle?.evidenceSchemaHash({ kind: "checkpoint-output", id: checkpointRecordKey(stored) }, stored, outcome.output.schemaHash, deriveSchemaHash(commitContract.output, "output")) ?? outcome.output.schemaHash) !== deriveSchemaHash(commitContract.output, "output")) {
    throw new Error(`transaction node "${context.node.id}" stored output is bound to a different output schema; refusing to replay`);
  }
  const proof = parseMatchingProof(input, outcome.proof.value, owned ? undefined : intent);
  const decode = () => commitContract.output.parse(outcome.output.value);
  const output = owned ? decode() : readEarlierSave(commitContract.id, decode, intent.writeIntentId);
  checkPublication(deps, stored, intent, outcome.disposition);
  if (canonicalJsonStringify(output) !== canonicalJsonStringify(commitContract.output.parse(Reflect.apply(completion.outputFromProof, undefined, [proof])))) {
    throw new Error(`${commitContract.id} checkpoint output disagrees with the retained proof`);
  }
  return {
    disposition: outcome.disposition,
    proofSource: outcome.proofSource,
    output: JsonValueSchema.parse(output),
    proof: JsonValueSchema.parse(proof),
  };
}

export function validateSettledCheckpoint(deps: ReuseDeps, input: CheckpointReplayInput): void {
  const { stored, envelope } = input;
  if (stored.workflowId !== envelope.workflow || stored.itemId !== envelope.itemId || stored.attempt !== envelope.attempt) {
    throw new Error("Reference review publication owner changed");
  }
  replayCheckpoint(deps, input, intentMatchingCheckpoint(deps, input));
}

async function replaySettledCheckpoint(deps: ReuseDeps, services: ReuseServices, input: CheckpointReplayInput): Promise<unknown> {
  const { context, commitContract, commitInput } = input;
  const settlement = intentMatchingCheckpoint(deps, input);
  const replay = replayCheckpoint(deps, input, settlement);
  await services.probe.requireCurrentPresence({ context, commitContract, commitInput, durable: settlement.intent });
  refuseStoppedRun(deps.authority.authority.runs.get(context.run.envelope.runId));
  return replay;
}

export function createSettledWriteReuse(deps: ReuseDeps, services: ReuseServices) {
  return {
    reuseDurableIntent: (input: RetainedEffectInput) => reuseDurableIntent(deps, services, input),
    replaySettledCheckpoint: (input: CheckpointReplayInput) => replaySettledCheckpoint(deps, services, input),
  };
}
