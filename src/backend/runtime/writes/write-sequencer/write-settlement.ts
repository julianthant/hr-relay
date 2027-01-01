import type { AnyCommitTaskContract } from "../../../../models/task/task-contract.js";
import { deriveSchemaHash } from "../../../../models/validation/schema-bound-value.js";
import { retainedRunProtectedBindings } from "../../../../models/write-safety/protected-input.js";
import { RunCheckpointRecordSchema, type RunCheckpointRecord } from "../../../../models/workflow/checkpoint.js";
import { IsoInstantSchema, WriteIntentIdSchema, type ActorId, type IsoInstant, type WriteIntentId } from "../../../../rules/identity/ids.js";
import { JsonValueSchema, type JsonValue } from "../../../../rules/validation/canonical-json.js";
import { TransactionOutcomeSchema } from "../../../../rules/write-safety/write-safety.js";
import { taskImplFingerprint } from "../../../../workflow-kit/fingerprints.js";
import { lifecycleCommandId, refuseStoppedRun, requireLifecycleApplied } from "../../../runs/lifecycle/run-record-service.js";
import { transactionCheckpointProvenance } from "../../../runs/provenance/task-provenance.js";
import { readEarlierSave, WriteParkedError, type WriteSequencerContext } from "../../execution/run-execution-write.js";
import { flushSettlementDiagnostics } from "../../execution/settlement-diagnostics.js";
import type { createTransactionTaskSteps } from "./transaction-task-steps.js";
import {
  buildCommittedSettlement,
  executeSequencedWriteCommit,
  TRANSACTION_OUTCOME_SCHEMA_HASH,
  type CommitSettlementIdentity,
} from "./write-commit.js";
import { authorityExceptionDetail, authorityReason, failureMessage, PostFenceWriteFailure } from "./write-failure.js";
import { requireNoEarlierAttestation, requireUnclaimedRecord, SavedAnswerRefusedError } from "./saved-answer-recovery.js";
import type { WriteSequencerDependencies, WriteSequencerRepositories } from "./write-sequencer-ports.js";

type SettlementDeps = Pick<WriteSequencerDependencies,
  "authority" | "clock" | "flushDiagnostics" | "hooks" | "ids" | "lifecycle" | "log" | "sessions">;
type DiagnosticFailure = ReturnType<typeof createTransactionTaskSteps>["reportDiagnosticFailure"];

type AlreadyPresentInput = Readonly<{
  context: WriteSequencerContext;
  commitContract: AnyCommitTaskContract;
  proofSource: "durable-intent" | "live-probe";
  proofValue: JsonValue;
  outputValue: JsonValue;
  recordObservedPresent?: unknown;
  reusedIntentId?: WriteIntentId;
}>;

type ParkInput = Readonly<{
  context: WriteSequencerContext;
  failure: PostFenceWriteFailure;
  cause?: Error;
  deliverCommitEnd?: () => void;
}>;

type VerifiedSettlementInput = Readonly<{
  context: WriteSequencerContext;
  intent: CommitSettlementIdentity["intent"];
  proofSource: "normal-output" | "recovery-probe" | "operator-attestation";
  proofValue: JsonValue;
  outputValue: JsonValue;
  observedRunVersion?: number;
  deliverCommitEnd?: () => void;
}>;

export function buildCancelledProof(repositories: WriteSequencerRepositories, input: Parameters<typeof buildCommittedSettlement>[0]) {
  const saved = { intent: input.intent, commitContract: input.commitContract, proof: input.proofValue };
  if (input.proofSource === "operator-attestation") requireUnclaimedRecord(repositories, saved);
  else requireNoEarlierAttestation(repositories, saved);
  return buildCommittedSettlement(input);
}

function settlementNow(deps: Pick<SettlementDeps, "clock">): IsoInstant {
  return IsoInstantSchema.parse(deps.clock.now().toISOString());
}

function buildAlreadyPresentCheckpoint(input: AlreadyPresentInput, now: IsoInstant,
  publication: ReturnType<WriteSequencerRepositories["writeIntents"]["getPublication"]>): RunCheckpointRecord {
  const { context, commitContract } = input;
  const envelope = context.run.envelope;
  const reusedWrite = publication === undefined ? undefined
    : { writeIntentId: publication.ledger.writeIntentId, publicationEventId: publication.timeline.eventId };
  const operatorConfirmed = publication?.ledger.proofSource === "operator-attestation";
  const proofSchemaHash = deriveSchemaHash(commitContract.writeSafety.completion.proofSchema, "output");
  const outputSchemaHash = deriveSchemaHash(commitContract.output, "output");
  const outcome = TransactionOutcomeSchema.parse({
    disposition: "already-present",
    proofSource: input.proofSource,
    proof: { schemaHash: proofSchemaHash, value: input.proofValue },
    output: { schemaHash: outputSchemaHash, value: input.outputValue },
    observedAt: now,
  });
  return RunCheckpointRecordSchema.parse({
    workflowId: context.descriptor.id,
    itemId: envelope.itemId,
    nodeId: String(context.node.id),
    attempt: envelope.attempt,
    claimGeneration: context.run.claimGeneration,
    runId: envelope.runId,
    output: { schemaHash: TRANSACTION_OUTCOME_SCHEMA_HASH, value: JsonValueSchema.parse(outcome),
      ...(reusedWrite === undefined ? {} : { reusedWrite }),
      ...(retainedRunProtectedBindings(context.run).length === 0 ? {} : { protectedBindings: retainedRunProtectedBindings(context.run) }) },
    descriptorVersion: context.descriptor.version,
    contractFingerprint: context.descriptor.contractFingerprint,
    implFingerprint: taskImplFingerprint(commitContract),
    provenance: transactionCheckpointProvenance(outcome, now).map(fact => operatorConfirmed ? { ...fact, source: "operator" } : fact),
    writtenAt: now,
  });
}

function recordAlreadyPresent(
  deps: SettlementDeps,
  input: AlreadyPresentInput,
  now: IsoInstant,
): void {
  const { context, commitContract, reusedIntentId } = input;
  const envelope = context.run.envelope;
  deps.authority.withAuthorityTransaction((repositories) => {
    refuseStoppedRun(repositories.runs.get(envelope.runId));
    if (input.recordObservedPresent !== undefined) {
      const recorded = repositories.writeIntents.recordObservedPresent(input.recordObservedPresent);
      if (recorded.state !== "recorded-observed-present") {
        throw new Error(
          `permanent key for ${commitContract.id} was claimed concurrently while recording a live-probe `
          + "present observation; refusing to settle over the race",
        );
      }
    }
    const publication = reusedIntentId === undefined ? undefined : readEarlierSave(commitContract.id, () => repositories.writeIntents.getPublication(reusedIntentId));
    if (reusedIntentId !== undefined && publication === undefined) throw new Error(`reused write ${reusedIntentId} has no confirmation publication`);
    repositories.runCheckpoints.insert(buildAlreadyPresentCheckpoint(input, now, publication));
    const current = repositories.runs.get(envelope.runId);
    if (current === undefined) throw new Error(`run ${envelope.runId} disappeared during settlement`);
    if (current.lifecycle.state !== "running") {
      throw new Error(`run ${envelope.runId} is ${current.lifecycle.state}; an already-present settlement requires a running claim`);
    }
    const applied = deps.lifecycle.workerTransition({
      commandId: lifecycleCommandId("sequencer-transition", { runId: envelope.runId,
        generation: context.claim.claimGeneration, version: current.version }),
      runId: envelope.runId,
      expectedVersion: current.version,
      claim: context.claim,
      lifecycle: {
        state: "running",
        workerId: current.lifecycle.workerId,
        claimedAt: current.lifecycle.claimedAt,
        heartbeatAt: now,
        currentNodeId: context.node.id,
      },
    });
    requireLifecycleApplied(applied);
  });
}

async function settleAlreadyPresent(deps: SettlementDeps, input: AlreadyPresentInput): Promise<unknown> {
  const now = settlementNow(deps);
  recordAlreadyPresent(deps, input, now);
  await flushSettlementDiagnostics(deps.flushDiagnostics, deps.log);
  return {
    disposition: "already-present",
    proofSource: input.proofSource,
    output: input.outputValue,
    proof: input.proofValue,
  };
}

function recordPark(deps: SettlementDeps, input: ParkInput, now: IsoInstant): void {
  const { context, failure } = input;
  const envelope = context.run.envelope;
  deps.authority.withAuthorityTransaction((repositories) => {
    const intent = repositories.writeIntents.get(failure.writeIntentId);
    const request = {
      writeIntentId: failure.writeIntentId,
      generation: failure.generation,
      expectedVersion: failure.intentVersion,
      code: failure.parkCode,
      message: failure.operatorMessage,
      authorityReason: failure.authorityReason,
      now,
    };
    if (intent?.status === "parked" && intent.recheck !== undefined) {
      repositories.writeIntents.parkRecheck({ ...request, commandId: intent.recheck.commandId });
    } else repositories.writeIntents.parkAttempt(request);
    const current = repositories.runs.get(envelope.runId);
    if (current === undefined) throw new Error(`run ${envelope.runId} disappeared while parking`);
    if (current.lifecycle.state !== "running") {
      throw new Error(
        `run ${envelope.runId} is ${current.lifecycle.state}; the intent is parked but the run cannot `
        + "transition to parked-write from here",
      );
    }
    const applied = deps.lifecycle.workerTransition({
      commandId: lifecycleCommandId("sequencer-transition", { runId: envelope.runId,
        generation: context.claim.claimGeneration, version: current.version }),
      runId: envelope.runId,
      expectedVersion: current.version,
      claim: context.claim,
      lifecycle: {
        state: "parked-write",
        writeIntentId: WriteIntentIdSchema.parse(failure.writeIntentId),
        intentGeneration: failure.generation,
        parkedAt: now,
        code: failure.parkCode,
        message: failure.operatorMessage,
      },
    });
    requireLifecycleApplied(applied);
  });
}

async function parkAfterFence(
  deps: SettlementDeps,
  reportDiagnosticFailure: DiagnosticFailure,
  input: ParkInput,
): Promise<never> {
  const { context, failure, cause = failure, deliverCommitEnd } = input;
  let closeFailure: string | undefined;
  try {
    await deps.sessions.closeAll("parked");
  } catch (error) {
    closeFailure = error instanceof Error ? error.message : "non-Error";
  }
  const now = settlementNow(deps);
  recordPark(deps, input, now);
  deliverCommitEnd?.();
  await flushSettlementDiagnostics(deps.flushDiagnostics, deps.log);
  if (closeFailure !== undefined) {
    try {
      deps.log.warn("browser close before write park failed", { writeIntentId: failure.writeIntentId, error: closeFailure });
    } catch { reportDiagnosticFailure(context); }
  }
  throw new WriteParkedError({
    writeIntentId: failure.writeIntentId,
    intentGeneration: failure.generation,
    parkCode: failure.parkCode,
    message: failure.message,
    cause,
  });
}

function claimedAtFor(context: WriteSequencerContext): string {
  const lifecycle = context.run.lifecycle;
  if (!("claimedAt" in lifecycle)) throw new Error("sequencer context has no original claim");
  return lifecycle.claimedAt;
}

async function settleVerified(deps: SettlementDeps, operator: ActorId, input: VerifiedSettlementInput) {
  const { context, intent, proofSource, proofValue, outputValue, observedRunVersion, deliverCommitEnd } = input;
  try {
    const commitContract = context.node.commit.uses;
    const built = buildCommittedSettlement({
      descriptor: context.descriptor, nodeId: String(context.node.id), run: context.run, intent,
      commitContract, operator, implFingerprint: taskImplFingerprint(commitContract),
      proofSource, proofValue, outputValue, confirmedAt: settlementNow(deps), ids: deps.ids,
    });
    if (built.outcome.disposition !== "committed") throw new Error("committed-settlement-disposition-mismatch");
    deps.authority.withAuthorityTransaction(repositories => {
      const runId = context.run.envelope.runId;
      const current = repositories.runs.get(runId);
      if (current === undefined) throw new Error(`run ${runId} disappeared from authority`);
      const parkedRead = intent.status === "parked" && intent.recheck !== undefined ? intent : undefined;
      if (parkedRead !== undefined && observedRunVersion === undefined) throw new Error("parked-write-read-version-required");
      const saved = { commitContract, intent, proof: proofValue };
      if (proofSource === "operator-attestation") requireUnclaimedRecord(repositories, saved);
      else requireNoEarlierAttestation(repositories, saved);
      executeSequencedWriteCommit(deps.authority, {
        run: { runId, expectedVersion: parkedRead === undefined ? current.version : observedRunVersion, claim: context.claim },
        checkpoint: built.checkpoint, commit: built.commit,
      }, { kind: "advance-running", claim: context.claim, claimedAt: claimedAtFor(context), port: deps.lifecycle,
        ...(parkedRead === undefined ? {} : { parkedRead }) }, deps.hooks);
    });
    deliverCommitEnd?.();
    await flushSettlementDiagnostics(deps.flushDiagnostics, deps.log);
    return built.outcome;
  } catch (error) {
    if (error instanceof SavedAnswerRefusedError) throw error;
    const attested = proofSource === "operator-attestation";
    throw new PostFenceWriteFailure({
      writeIntentId: intent.writeIntentId,
      generation: intent.generation,
      intentVersion: intent.version,
      parkCode: "unknown",
      message: `the save was ${attested ? "confirmed by the operator" : "proven"} but its settlement did not commit: ${failureMessage(error)}`,
      operatorMessage: attested ? "Relay could not record your confirmation. Answer again."
        : "The save was proven but could not be recorded; check again to confirm it",
      authorityReason: authorityReason(context.run, "post-fence-session-exception", "settlement", authorityExceptionDetail(error)),
      cause: error,
    });
  }
}

export function createWriteSettlement(deps: SettlementDeps, operator: ActorId, reportDiagnosticFailure: DiagnosticFailure) {
  return {
    settleAlreadyPresent: (input: AlreadyPresentInput) => settleAlreadyPresent(deps, input),
    settleVerified: (input: VerifiedSettlementInput) => settleVerified(deps, operator, input),
    parkAfterFence: (input: ParkInput) => parkAfterFence(deps, reportDiagnosticFailure, input),
  };
}
