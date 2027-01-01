import { reconstructConfirmedOperation } from "../../../../models/events/confirmed-operation.js";
import { runClaim, type RunRecord } from "../../../../models/run/record.js";
import type { RunClaimToken } from "../../../../models/run/worker.js";
import type { AnyCommitTaskContract } from "../../../../models/task/task-contract.js";
import { deriveSchemaHash } from "../../../../models/validation/schema-bound-value.js";
import { RunCheckpointRecordSchema, type RunCheckpointRecord } from "../../../../models/workflow/checkpoint.js";
import { retainedRunProtectedBindings, valueFreeProtectedData } from "../../../../models/write-safety/protected-input.js";
import type { IdFactory } from "../../../../rules/identity/identifiers.js";
import { FingerprintSchema, IsoInstantSchema, NodeIdSchema, type ActorId, type Fingerprint } from "../../../../rules/identity/ids.js";
import { canonicalJsonStringify, JsonValueSchema, type JsonValue } from "../../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../rules/validation/sha256.js";
import type { AnyWorkflowDescriptor } from "../../../../workflow-kit/workflow.js";
import { transactionCheckpointProvenance } from "../../../runs/provenance/task-provenance.js";
import type { WriteSequencerRepositories, WriteSequencerAuthority, WriteSequencerHooks } from "./write-sequencer-ports.js";
import {
  ParkedWriteResolutionBindingSchema,
  TransactionOutcomeSchema,
  type TransactionOutcome,
  type WriteIntentRecord,
} from "../../../../rules/write-safety/write-safety.js";
import {
  lifecycleCommandId,
  requireLifecycleApplied,
  RunLifecycleRefusedError,
  type RunContinuationPort,
  type WorkerRunLifecyclePort,
} from "../../../runs/lifecycle/run-record-service.js";
import {
  AtomicWriteCommitReportSchema,
  SequencedWriteCommitInputSchema,
  type AtomicWriteCommitReport,
} from "../../../storage/sqlite/write-commit-contracts.js";

export const TRANSACTION_OUTCOME_SCHEMA_HASH = deriveSchemaHash(TransactionOutcomeSchema, "output");

type SequencedRunTransition =
  | Readonly<{
    kind: "advance-running"; claim: RunClaimToken; claimedAt: string;
    port: Pick<WorkerRunLifecyclePort, "workerTransition">;
    parkedRead?: Extract<WriteIntentRecord, { status: "parked" }>;
  }>
  | Readonly<{ kind: "resume-queued"; startAt: string; commandId: string; port: RunContinuationPort }>;

interface SequencedWriteCommitResult {
  readonly report: AtomicWriteCommitReport;
  readonly run: RunRecord;
}

function requireRecoveryIdentity(intent: WriteIntentRecord | undefined) {
  if (intent === undefined || intent.status === "observed-present") throw new Error("write-recovery-attempt-identity-missing");
  return intent;
}

type ParsedCommit = ReturnType<typeof SequencedWriteCommitInputSchema.parse>;

function replayReport(repositories: WriteSequencerRepositories, parsed: ParsedCommit, intent: Extract<WriteIntentRecord, { status: "committed" }>) {
  const report = AtomicWriteCommitReportSchema.parse({
    state: "committed", intent,
    attempt: repositories.writeAttempts.get(intent.currentAttemptId),
    ...(() => {
      const event = repositories.timelineEvents.get(lifecycleCommandId("timeline-operation-confirmed", { writeIntentId: intent.writeIntentId, generation: intent.generation }));
      if (event === undefined) throw new Error("confirmed-history-replay-missing");
      const restored = reconstructConfirmedOperation(repositories, event);
      return { transaction: restored.ledger, committedSpan: restored.span };
    })(),
  });
  const checkpoint = repositories.runCheckpoints.get({ workflowId: parsed.checkpoint.workflowId, itemId: parsed.checkpoint.itemId,
    nodeId: parsed.checkpoint.nodeId, attempt: parsed.checkpoint.attempt, claimGeneration: parsed.checkpoint.claimGeneration });
  if (canonicalJsonStringify(checkpoint) !== canonicalJsonStringify(parsed.checkpoint)
    || canonicalJsonStringify(report.transaction) !== canonicalJsonStringify(parsed.commit.transaction)
    || canonicalJsonStringify(report.committedSpan) !== canonicalJsonStringify(parsed.commit.committedSpan)
    || canonicalJsonStringify(intent.completionProof) !== canonicalJsonStringify(parsed.commit.completionProof)
    || intent.confirmedAt !== parsed.commit.confirmedAt || intent.generation !== parsed.commit.generation) {
    throw new Error("write settlement replay differs from its durable evidence");
  }
  return report;
}

function requireCurrentClaim(current: RunRecord, parsed: ParsedCommit, transition: SequencedRunTransition) {
  if (current.version !== parsed.run.expectedVersion) {
    throw new RunLifecycleRefusedError({
      state: "refused", refusal: {
        reason: "conflict", currentVersion: current.version,
      }
    });
  }
  if (transition.kind === "advance-running") requireRunningClaim(current, parsed, transition);
  else if (current.lifecycle.state !== "parked-write"
    || current.lifecycle.writeIntentId !== parsed.commit.writeIntentId
    || current.lifecycle.intentGeneration !== parsed.commit.generation) {
    throw new Error("resume-queued settlement requires the exact parked write intent and generation");
  }
}

function requireRunningClaim(current: RunRecord, parsed: ParsedCommit, transition: Extract<SequencedRunTransition, { kind: "advance-running" }>) {
  if (parsed.run.claim !== undefined
    && (parsed.run.claim.workerId !== transition.claim.workerId
      || parsed.run.claim.claimGeneration !== transition.claim.claimGeneration)) {
    throw new Error(`run ${parsed.run.runId} beat-⑦ bundle claim disagrees with the transition claim`);
  }
  const held = runClaim(current);
  if (held === undefined || held.workerId !== transition.claim.workerId
    || held.claimGeneration !== transition.claim.claimGeneration) {
    throw new RunLifecycleRefusedError({ state: "refused", refusal: { reason: "lost" } });
  }
  if (current.lifecycle.state !== "running" || current.lifecycle.claimedAt !== transition.claimedAt) {
    throw new Error("beat ⑦ requires the exact running claim holder");
  }
}

function commitAttempt(authority: WriteSequencerAuthority, intent: WriteIntentRecord | undefined,
  transition: SequencedRunTransition, parsed: ParsedCommit) {
  if (transition.kind !== "advance-running") return authority.writes.commitWriteAttempt(parsed.commit, parsed.checkpoint);
  const observed = transition.parkedRead;
  if (observed?.recheck === undefined) {
    if (intent?.status === "parked" && intent.recheck !== undefined) throw new Error("parked-write-read-binding-required");
    return authority.writes.commitWriteAttempt(parsed.commit, parsed.checkpoint);
  }
  const { recheck } = observed;
  if (intent?.status !== "parked" || intent.version !== observed.version
    || canonicalJsonStringify(intent.recheck ?? null) !== canonicalJsonStringify(recheck)) {
    throw new Error("parked-write-read-binding-changed");
  }
  return authority.writes.commitRecheckedParkedWrite({
    commit: parsed.commit, checkpoint: parsed.checkpoint,
    expectedIntentVersion: observed.version, observedRunVersion: parsed.run.expectedVersion, claim: transition.claim,
    resolution: ParkedWriteResolutionBindingSchema.parse({
      commandId: recheck.commandId, auditId: recheck.auditId, expectedRunVersion: recheck.expectedRunVersion,
      writeIntentId: observed.writeIntentId, writeAttemptId: observed.currentAttemptId, generation: observed.generation,
      bindingProofDigest: observed.bindingProofDigest, idempotencyKeyDigest: observed.idempotencyKeyDigest,
      runId: observed.runId, runAttempt: observed.runAttempt, decision: "present", resolvedAt: parsed.commit.confirmedAt,
    }),
  });
}

export function executeSequencedWriteCommit(
  authority: WriteSequencerAuthority,
  input: unknown,
  transition: SequencedRunTransition,
  hooks?: WriteSequencerHooks,
): SequencedWriteCommitResult {
  const parsed = SequencedWriteCommitInputSchema.parse(input);
  const commandId = lifecycleCommandId(`write-${transition.kind}`, {
    runId: parsed.run.runId, expectedVersion: parsed.run.expectedVersion,
    writeIntentId: parsed.commit.writeIntentId, generation: parsed.commit.generation,
    ...(transition.kind === "resume-queued" ? { sourceCommandId: transition.commandId } : {}),
  });
  return authority.withAuthorityTransaction((repositories) => {
    const current = repositories.runs.get(parsed.run.runId);
    if (current === undefined) throw new Error(`run ${parsed.run.runId} does not exist`);
    const intent = repositories.writeIntents.get(parsed.commit.writeIntentId);
    const evidenceFingerprint = FingerprintSchema.parse(sha256Hex(canonicalJsonStringify(
      valueFreeProtectedData(parsed, retainedRunProtectedBindings(current)),
    )));
    const advance = () => transition.kind === "advance-running"
      ? transition.port.workerTransition({
        commandId, ...parsed.run, claim: transition.claim, evidenceFingerprint,
        lifecycle: {
          state: "running", workerId: transition.claim.workerId, claimedAt: transition.claimedAt,
          heartbeatAt: parsed.commit.confirmedAt, currentNodeId: NodeIdSchema.parse(parsed.checkpoint.nodeId)
        }
      })
      : transition.port.transition({
        commandId, runId: parsed.run.runId, expectedVersion: parsed.run.expectedVersion,
        evidenceFingerprint, lifecycle: { state: "queued" }, writeResolution: { kind: "recovery", writeIntentId: parsed.commit.writeIntentId, generation: parsed.commit.generation, writeAttemptId: requireRecoveryIdentity(intent).currentAttemptId, bindingProofDigest: requireRecoveryIdentity(intent).bindingProofDigest, decision: "present" },
        startAt: NodeIdSchema.parse(transition.startAt)
      });
    if (intent?.status === "committed") {
      const outcome = advance();
      const run = requireLifecycleApplied(outcome);
      if (outcome.state !== "applied-already") throw new Error("committed write has no exact lifecycle settlement replay");
      const report = replayReport(repositories, parsed, intent);
      return Object.freeze({ report, run });
    }
    requireCurrentClaim(current, parsed, transition);
    const report = commitAttempt(authority, intent, transition, parsed);
    hooks?.afterSequencedStep?.("commit-write-attempt");
    repositories.runCheckpoints.insert(parsed.checkpoint);
    hooks?.afterSequencedStep?.("transaction-checkpoint");
    const run = requireLifecycleApplied(advance());
    hooks?.afterSequencedStep?.("run-transition");
    return Object.freeze({ report, run });
  });
}

export interface CommitSettlementIdentity {
  readonly descriptor: AnyWorkflowDescriptor;
  readonly nodeId: string;
  readonly run: RunRecord;
  readonly intent: Extract<WriteIntentRecord, { status: "attempting" | "parked" }>;
  readonly commitContract: AnyCommitTaskContract;
  readonly operator: ActorId;
  readonly implFingerprint: Fingerprint;
}

interface CommittedSettlementInput extends CommitSettlementIdentity {
  readonly proofSource: "normal-output" | "recovery-probe" | "operator-attestation";
  readonly proofValue: JsonValue;
  readonly outputValue: JsonValue;
  readonly confirmedAt: string;
  readonly ids: IdFactory;
}

export function buildCommittedSettlement(input: CommittedSettlementInput): {
  readonly commit: unknown;
  readonly checkpoint: RunCheckpointRecord;
  readonly outcome: TransactionOutcome;
} {
  const { intent, run, commitContract } = input;
  const envelope = run.envelope;
  const proofSchemaHash = deriveSchemaHash(commitContract.writeSafety.completion.proofSchema, "output");
  const outputSchemaHash = deriveSchemaHash(commitContract.output, "output");
  const confirmedAt = IsoInstantSchema.parse(input.confirmedAt);
  const instance = envelope.resolvedInstance[intent.system];
  if (instance === undefined) {
    throw new Error(
      `run ${envelope.runId} resolved no ${intent.system} instance at enqueue; a ledger entry cannot fabricate one`,
    );
  }
  const outcome = TransactionOutcomeSchema.parse({
    disposition: "committed",
    proofSource: input.proofSource,
    proof: { schemaHash: proofSchemaHash, value: input.proofValue },
    output: { schemaHash: outputSchemaHash, value: input.outputValue },
    confirmedAt,
  });
  const transaction = buildTransaction(input, proofSchemaHash, confirmedAt, instance);
  const committedSpan = buildCommittedSpan(input, outcome, confirmedAt);
  const checkpoint = buildTransactionCheckpoint(input, outcome, confirmedAt, input.proofSource);
  const commit = {
    writeIntentId: intent.writeIntentId,
    generation: intent.generation,
    completionProof: { schemaHash: proofSchemaHash, value: input.proofValue },
    confirmedAt,
    outcome,
    transaction,
    committedSpan,
  };
  return Object.freeze({ commit, checkpoint, outcome });
}

function buildTransaction(input: CommittedSettlementInput, proofSchemaHash: string, confirmedAt: string, instance: string) {
  const { intent, run: { envelope }, commitContract } = input;
  const subject = intent.bindingProof.kind === "subject-match"
    ? { state: "present", value: intent.bindingProof.expected }
    : { state: "absent" };
  const completionKind = commitContract.writeSafety.completion.kind;
  return {
    workflowId: intent.workflowId,
    itemId: intent.itemId,
    system: intent.system,
    idempotencyKey: intent.idempotencyKey,
    idempotencyKeyDigest: intent.idempotencyKeyDigest,
    writeIntentId: intent.writeIntentId,
    intentGeneration: intent.generation,
    proof: { schemaHash: proofSchemaHash, value: input.proofValue },
    completionKind,
    proofSource: input.proofSource,
    bindingProofDigest: intent.bindingProofDigest,
    subject,
    runId: envelope.runId,
    traceId: envelope.traceId,
    attempt: envelope.attempt,
    operator: input.operator,
    instance,
    configFingerprint: envelope.configFingerprint,
    dryRun: false,
    fencedAt: intent.fencedAt,
    confirmedAt,
    externalOccurredAt: { state: "absent" },
  };
}

function buildCommittedSpan(input: CommittedSettlementInput, outcome: TransactionOutcome, confirmedAt: string) {
  const { intent, run: { envelope } } = input;
  return {
    kind: "write-committed-span",
    writeIntentId: intent.writeIntentId,
    intentGeneration: intent.generation,
    runId: envelope.runId,
    traceId: envelope.traceId,
    workflowId: intent.workflowId,
    itemId: intent.itemId,
    attempt: envelope.attempt,
    system: intent.system,
    idempotencyKey: intent.idempotencyKey,
    idempotencyKeyDigest: intent.idempotencyKeyDigest,
    bindingProofDigest: intent.bindingProofDigest,
    occurredAt: confirmedAt,
    outcome,
  };
}

function buildTransactionCheckpoint(
  identity: CommitSettlementIdentity,
  outcome: TransactionOutcome,
  writtenAt: string,
  proofSource: string,
): RunCheckpointRecord {
  const envelope = identity.run.envelope;
  const instant = IsoInstantSchema.parse(writtenAt);
  const provenance = transactionCheckpointProvenance(outcome, instant);
  return RunCheckpointRecordSchema.parse({
    workflowId: identity.descriptor.id,
    itemId: envelope.itemId,
    nodeId: identity.nodeId,
    attempt: envelope.attempt,

    claimGeneration: identity.run.claimGeneration,
    runId: envelope.runId,
    output: {
      schemaHash: TRANSACTION_OUTCOME_SCHEMA_HASH,
      value: JsonValueSchema.parse(outcome),
      ...(retainedRunProtectedBindings(identity.run).length === 0 ? {} : { protectedBindings: retainedRunProtectedBindings(identity.run) }),
    },
    descriptorVersion: proofSource !== "normal-output" ? envelope.descriptorVersion : identity.descriptor.version,
    contractFingerprint: proofSource !== "normal-output" ? envelope.contractFingerprint : identity.descriptor.contractFingerprint,
    implFingerprint: identity.implFingerprint,
    provenance,
    writtenAt: instant,
  });
}
