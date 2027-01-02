import { holdsWriteAnswer } from "../write-answer-authority.js";
import { settleCancelledSave } from "./cancelled-save-settlement.js";
import type { z } from "zod";
import { ConfirmationPublicationSchema, confirmedOperationTimeline, reconstructConfirmedOperation, type ConfirmationPublication } from "../../../../models/events/confirmed-operation.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { RunClaimTokenSchema } from "../../../../models/run/worker.js";
import { RunCheckpointRecordSchema } from "../../../../models/workflow/checkpoint.js";
import type { CommandAuditRecord } from "../../../../rules/commands/commands.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { authenticateParkedWriteRecheck, confirmsSavedWrite } from "../../../../rules/write-safety/parked-resolution.js";
import { WriteAttemptRecordSchema, WriteIntentRecordSchema, type WriteIntentRecord, type WriteAttemptRecord } from "../../../../rules/write-safety/write-safety.js";
import type { AuthorityRepositories, AuthorityWriteCommitHooks } from "../authority-repositories.js";
import type { WriteEvent } from "../../../../rules/write-safety/write-transitions.js";
import { AtomicWriteCommitInputSchema, AtomicWriteCommitReportSchema, ResolvedParkedWriteAbsenceInputSchema, ResolvedParkedWriteCommitInputSchema, WriteFenceRecordsSchema, type applyWriteTransition, type AtomicWriteCommitReport } from "../write-commit-contracts.js";
import { assertCurrentExecution } from "./terminal-evidence-checks.js";
import { timelineEvidenceRepositories, assertConfirmationPublication, authenticateStoredWriteResolution } from "../authority-run-evidence.js";
import type { SessionReader } from "./session.js";

export type WriteConfirmationConnection = Readonly<{
  now(): string;
  rows: Readonly<{
    transitionWrite(id: string, expected: Readonly<{ generation: number; version?: number }>,
      event: Extract<WriteEvent, { type: "commit" | "resolve-present" | "resolve-absent" }>): ReturnType<typeof applyWriteTransition>;
    replaceIntent(record: WriteIntentRecord, publication?: ConfirmationPublication): void;
    replaceAttempt(record: WriteAttemptRecord): void;
    requireAttempt(id: string): WriteAttemptRecord;
  }>;
  transaction<T>(work: () => T): T;
  readRun(runId: string): RunRecord | undefined;
  holdsWriteAnswer(run: RunRecord): boolean;
  readCommand: AuthorityRepositories["commands"]["get"];
  readAudit(id: string): CommandAuditRecord | undefined;
  assertCurrentExecution(runId: string, claim: z.infer<typeof RunClaimTokenSchema>): void;
  afterStorageStep: AuthorityWriteCommitHooks["afterStorageStep"];
  insertCheckpoint: AuthorityRepositories["runCheckpoints"]["insert"];
  reconstruct: (history: Parameters<typeof reconstructConfirmedOperation>[1]) => ReturnType<typeof reconstructConfirmedOperation>;
  appendTimeline: AuthorityRepositories["timelineEvents"]["append"];
  assertPublication(intentId: string): void;
  authenticateStoredResolution(intent: WriteIntentRecord): void;
}>;

type Commit = z.infer<typeof AtomicWriteCommitInputSchema>;
type Checkpoint = z.infer<typeof RunCheckpointRecordSchema>;
type FencedIntent = Exclude<WriteIntentRecord, { status: "observed-present" }>;
type ParkedIntent = Extract<WriteIntentRecord, { status: "parked" }>;
function assertCommitCheckpointOwner(run: RunRecord | undefined, checkpoint: Checkpoint, currentIntent: FencedIntent, traceId: string): void {
  if(run===undefined || checkpoint.runId!==currentIntent.runId || checkpoint.workflowId!==currentIntent.workflowId
    || checkpoint.itemId!==currentIntent.itemId || checkpoint.attempt!==currentIntent.runAttempt
    || run.envelope.workflow!==checkpoint.workflowId || run.envelope.itemId!==checkpoint.itemId
    || run.envelope.attempt!==checkpoint.attempt || Number(run.claimGeneration)!==Number(checkpoint.claimGeneration)
    || run.envelope.descriptorVersion!==checkpoint.descriptorVersion || run.envelope.contractFingerprint!==checkpoint.contractFingerprint
    || run.envelope.traceId!==traceId)throw new Error("confirmed-history-checkpoint-owner-mismatch");
}
function assertRecheckedCheckpointOwner(
  input: Readonly<{ run: RunRecord; current: ParkedIntent; nodeId: string }>, checkpoint: Checkpoint, commit: Commit,
): void {
  const { run, current, nodeId } = input;
  if (checkpoint.writtenAt !== commit.confirmedAt || checkpoint.runId !== current.runId
    || checkpoint.workflowId !== current.workflowId || checkpoint.itemId !== current.itemId
    || checkpoint.attempt !== current.runAttempt || Number(checkpoint.claimGeneration) !== Number(run.claimGeneration)
    || checkpoint.nodeId !== nodeId || checkpoint.descriptorVersion !== run.envelope.descriptorVersion
    || checkpoint.contractFingerprint !== run.envelope.contractFingerprint || commit.transaction.traceId !== run.envelope.traceId
    || canonicalJsonStringify(checkpoint.output.value) !== canonicalJsonStringify(commit.outcome)) throw new Error("parked-write-resolution-checkpoint-mismatch");
}
function publishCommittedWrite(
  connection: Pick<WriteConfirmationConnection, "now" | "rows" | "afterStorageStep" | "insertCheckpoint" | "reconstruct" | "appendTimeline" | "assertPublication">,
  { parsed, checkpoint, committedIntent, committedAttempt }: Readonly<{
    parsed: Commit; checkpoint: Checkpoint; committedIntent: WriteIntentRecord; committedAttempt: WriteAttemptRecord;
  }>,
): void {
  const history = confirmedOperationTimeline({ ledger: parsed.transaction,
    span: parsed.committedSpan, checkpoint, writeAttemptId: committedAttempt.writeAttemptId,
    recordedAt: connection.now() });
  const publication = ConfirmationPublicationSchema.parse({format:1,ledger:parsed.transaction,span:parsed.committedSpan,checkpoint,timeline:history});
  connection.rows.replaceIntent(committedIntent,publication);
  connection.afterStorageStep("intent-state");
  connection.rows.replaceAttempt(committedAttempt);
  connection.afterStorageStep("attempt-state");
  connection.insertCheckpoint(checkpoint);
  connection.afterStorageStep("transaction-checkpoint");
  const reconstructed = connection.reconstruct( history);
  if (canonicalJsonStringify(reconstructed.ledger) !== canonicalJsonStringify(parsed.transaction)
    || canonicalJsonStringify(reconstructed.span) !== canonicalJsonStringify(parsed.committedSpan)) {
    throw new Error("confirmed-history-lossless-reconstruction-failed");
  }
  connection.appendTimeline(history);
  connection.afterStorageStep("timeline-event");
  connection.assertPublication(history.payload.kind === "operation-confirmed" ? history.payload.facts.writeIntentId : "");
}
function commitWriteAttempt(connection: WriteConfirmationConnection, input: unknown, checkpointInput: unknown): AtomicWriteCommitReport {
  const parsed = AtomicWriteCommitInputSchema.parse(input);
  const checkpoint = RunCheckpointRecordSchema.parse(checkpointInput);
  if (checkpoint.writtenAt !== parsed.confirmedAt
    || canonicalJsonStringify(checkpoint.output.value) !== canonicalJsonStringify(parsed.outcome)) {
    throw new Error("confirmed-history-checkpoint-outcome-mismatch");
  }
  return connection.transaction(() => {
    const next = connection.rows.transitionWrite(parsed.writeIntentId, { generation: parsed.generation }, { type: "commit" });
    const { intent: currentIntent, attempt: currentAttempt } = next;
    WriteFenceRecordsSchema.parse({ intent: currentIntent, attempt: currentAttempt });
    assertAtomicCommitMatchesIntent(parsed, currentIntent);
    const run=connection.readRun(currentIntent.runId);
    assertCommitCheckpointOwner(run, checkpoint, currentIntent, parsed.transaction.traceId);

    const committedIntent = WriteIntentRecordSchema.parse({
      ...currentIntent,
      status: next.status,
      completionProof: parsed.completionProof,
      confirmedAt: parsed.confirmedAt,
      version: currentIntent.version + 1,
      updatedAt: parsed.confirmedAt,
    });
    const committedAttempt = WriteAttemptRecordSchema.parse({
      ...currentAttempt,
      outcome: {
        state: next.outcome,
        completionProof: parsed.completionProof,
        confirmedAt: parsed.confirmedAt,
      },
      recordedAt: parsed.confirmedAt,
    });

    publishCommittedWrite(connection, { parsed, checkpoint, committedIntent, committedAttempt });

    return AtomicWriteCommitReportSchema.parse({
      state: "committed",
      intent: committedIntent,
      attempt: committedAttempt,
      transaction: parsed.transaction,
      committedSpan: parsed.committedSpan,
    });
  });
}
function requireParkedReadRun(connection: WriteConfirmationConnection, intent: WriteIntentRecord, observedRunVersion: number) {
  if (intent.status !== "parked") throw new Error("parked-write-resolution-run-cas-mismatch");
  const run = connection.readRun(intent.runId);
  if (run?.lifecycle.state !== "running" || run.cancelRequested === true
    || run.version !== observedRunVersion || run.envelope.attempt !== intent.runAttempt) {
    throw new Error("parked-write-resolution-run-cas-mismatch");
  }
  return { ...run, lifecycle: run.lifecycle };
}
function commitRecheckedParkedWrite(connection: WriteConfirmationConnection, input: unknown): AtomicWriteCommitReport {
  const request = ResolvedParkedWriteCommitInputSchema.parse(input);
  const {commit,checkpoint,resolution} = request;
  return connection.transaction(()=>{
    const next = connection.rows.transitionWrite(commit.writeIntentId,{generation:commit.generation,version:request.expectedIntentVersion},{type:"resolve-present",resolution});
    const {intent:current,attempt} = next;
    const run = requireParkedReadRun(connection, current, request.observedRunVersion);
    if (current.status !== "parked" || current.recheck?.commandId !== resolution.commandId
      || commit.outcome.disposition !== "committed" || commit.outcome.proofSource === "normal-output") {
      throw new Error("parked-write-recheck-run-mismatch");
    }
    connection.assertCurrentExecution(current.runId, request.claim);
    const { command } = authenticateParkedWriteRecheck(current, attempt, connection.readCommand(resolution.commandId), connection.readAudit(resolution.auditId));
    if (!confirmsSavedWrite(command) && (command.type === "recheck-write" || commit.outcome.proofSource === "operator-attestation")) {
      throw new Error("parked-write-saved-answer-required");
    }
    assertAtomicCommitMatchesIntent(commit,current);
    assertRecheckedCheckpointOwner({ run, current, nodeId: current.recheck.nodeId }, checkpoint, commit);
    const {parkedCode:_code,message:_message,authorityReason:_reason,status:_status,recheck:_recheck,...base} = current;
    const intent = WriteIntentRecordSchema.parse({...base,status:next.status,completionProof:commit.completionProof,
      confirmedAt:commit.confirmedAt,version:current.version+1,updatedAt:commit.confirmedAt,resolution});
    connection.authenticateStoredResolution(intent);
    publishRechecked(connection, commit, checkpoint, { intent, attempt });
    if (canonicalJsonStringify(connection.rows.requireAttempt(attempt.writeAttemptId)) !== canonicalJsonStringify(attempt)) throw new Error("parked-write-resolution-original-attempt-changed");
    return AtomicWriteCommitReportSchema.parse({state:"committed",intent,attempt,transaction:commit.transaction,committedSpan:commit.committedSpan});
  });
}
function publishRechecked(connection: WriteConfirmationConnection, commit: Commit, checkpoint: Checkpoint,
  { intent, attempt }: { intent: WriteIntentRecord; attempt: WriteAttemptRecord }) {
  const history = confirmedOperationTimeline({ledger:commit.transaction,span:commit.committedSpan,checkpoint,
    writeAttemptId:attempt.writeAttemptId,recordedAt:connection.now()});
  const publication = ConfirmationPublicationSchema.parse({format:1,ledger:commit.transaction,span:commit.committedSpan,checkpoint,timeline:history});
  connection.rows.replaceIntent(intent,publication);
  connection.afterStorageStep("intent-state");
  connection.insertCheckpoint(checkpoint);
  connection.afterStorageStep("transaction-checkpoint");
  const restored = connection.reconstruct(history);
  if (canonicalJsonStringify(restored.ledger) !== canonicalJsonStringify(commit.transaction)
    || canonicalJsonStringify(restored.span) !== canonicalJsonStringify(commit.committedSpan)) throw new Error("parked-write-resolution-history-mismatch");
  connection.appendTimeline(history);
  connection.afterStorageStep("timeline-event");
  connection.assertPublication(history.payload.kind === "operation-confirmed" ? history.payload.facts.writeIntentId : "");
}
function settleResolvedParkedAbsence(connection: WriteConfirmationConnection, input: unknown): WriteIntentRecord {
  const request = ResolvedParkedWriteAbsenceInputSchema.parse(input);
  return connection.transaction(()=>{
    const next = connection.rows.transitionWrite(request.writeIntentId,{generation:request.generation,version:request.expectedIntentVersion},{type:"resolve-absent",resolution:request.resolution});
    const {intent:current,attempt} = next;
    const run = requireParkedReadRun(connection, current, request.observedRunVersion);
    if (current.status !== "parked" || run.envelope.dryRun || current.recheck?.commandId !== request.resolution.commandId
      || current.recheck.auditId !== request.resolution.auditId || current.recheck.nodeId !== run.envelope.startAt
      || current.recheck.nodeId !== run.lifecycle.currentNodeId) {
      throw new Error("parked-write-resolution-run-cas-mismatch");
    }
    connection.assertCurrentExecution(current.runId, request.claim);
    const checked = authenticateParkedWriteRecheck(current, attempt, connection.readCommand(current.recheck.commandId),
      connection.readAudit(current.recheck.auditId));
    if (checked.command.type !== "resolve-write-absent") throw new Error("parked-write-absence-request-required");
    if (Date.parse(request.settlement.evidence.observedAt) < Date.parse(run.lifecycle.claimedAt)) {
      throw new Error("parked-write-resolution-absence-proof-mismatch");
    }
    if (connection.holdsWriteAnswer(run)) throw new Error("parked-write-absence-answer-unverified");
    const {parkedCode:_code,message:_message,authorityReason:_reason,status:_status,recheck:_recheck,...base} = current;
    const intent = WriteIntentRecordSchema.parse({...base,status:next.status,settlement:request.settlement,
      resolvedAt:request.resolution.resolvedAt,version:current.version+1,updatedAt:request.resolution.resolvedAt,resolution:request.resolution});
    connection.authenticateStoredResolution(intent);
    connection.rows.replaceIntent(intent);
    connection.afterStorageStep("intent-state");
    if (canonicalJsonStringify(connection.rows.requireAttempt(attempt.writeAttemptId)) !== canonicalJsonStringify(attempt)) throw new Error("parked-write-resolution-original-attempt-changed");
    return intent;
  });
}
function assertAtomicCommitMatchesIntent(
  input: z.infer<typeof AtomicWriteCommitInputSchema>,
  intent: FencedIntent,
): void {
  const ledger = { kind: "ledger-entry", entry: input.transaction };
  const span = input.committedSpan;
  if (ledger.kind !== "ledger-entry" || span.kind !== "write-committed-span" || input.outcome.disposition !== "committed") {
    throw new Error("atomic write commit payload arms were not narrowed after strict parsing");
  }
  const expected = {
    writeIntentId: intent.writeIntentId,
    intentGeneration: intent.generation,
    workflowId: intent.workflowId,
    itemId: intent.itemId,
    system: intent.system,
    idempotencyKey: intent.idempotencyKey,
    idempotencyKeyDigest: intent.idempotencyKeyDigest,
    bindingProofDigest: intent.bindingProofDigest,
    runId: intent.runId,
    attempt: intent.runAttempt,
  };
  for (const [field, value] of Object.entries(expected)) {
    const ledgerValue = ledger.entry[field as keyof typeof ledger.entry];
    const spanValue = span[field as keyof typeof span];
    if (ledgerValue !== value || spanValue !== value) {
      throw new Error(`atomic confirmed facts ${field} do not match intent ${intent.writeIntentId}`);
    }
  }
  if (ledger.entry.fencedAt !== intent.fencedAt
    || ledger.entry.confirmedAt !== input.confirmedAt
    || ledger.entry.proofSource !== input.outcome.proofSource
    || span.occurredAt !== input.confirmedAt
    || canonicalJsonStringify(ledger.entry.proof) !== canonicalJsonStringify(input.completionProof)) {
    throw new Error(`atomic confirmed facts do not match proof/timing for intent ${intent.writeIntentId}`);
  }
  if (ledger.entry.traceId !== span.traceId) {
    throw new Error(`atomic confirmed facts do not share trace identity for intent ${intent.writeIntentId}`);
  }
  assertConfirmationSubject(ledger.entry, intent);
}
function assertConfirmationSubject(entry: Commit["transaction"], intent: FencedIntent): void {
  if (intent.bindingProof.kind === "subject-match") {
    if (entry.subject.state !== "present"
      || canonicalJsonStringify(entry.subject.value) !== canonicalJsonStringify(intent.bindingProof.expected)) {
      throw new Error(`ledger subject does not match the fenced binding proof for intent ${intent.writeIntentId}`);
    }
  } else if (entry.subject.state !== "absent") {
    throw new Error(`ledger subject must be absent for unscoped binding proof on intent ${intent.writeIntentId}`);
  }
}

export function bindWriteConfirmationConnection(session: SessionReader<"clock" | "database" | "executionProofConnection" | "repositories" | "runRows" | "withAuthorityTransaction" | "writeCommitHooks" | "writeRows">): WriteConfirmationConnection {
  return {
    get rows() { return session().writeRows; },
    now: () => session().clock.now().toISOString(),
    transaction: work => session().withAuthorityTransaction(work),
    readRun: runId => session().runRows.read(runId),
    holdsWriteAnswer: run => holdsWriteAnswer(session().repositories(), run, "active-claim"),
    readCommand: id => session().repositories().commands.get(id),
    readAudit: id => session().repositories().commandAudits.get(id),
    assertCurrentExecution: (id, claim) => assertCurrentExecution(session().executionProofConnection, id, claim),
    afterStorageStep: step => { session().writeCommitHooks?.afterStorageStep(step); },
    insertCheckpoint: input => session().repositories().runCheckpoints.insert(input),
    reconstruct: history => reconstructConfirmedOperation(timelineEvidenceRepositories(session().database), history),
    appendTimeline: record => session().repositories().timelineEvents.append(record),
    assertPublication: id => assertConfirmationPublication(session().database, id),
    authenticateStoredResolution: intent => authenticateStoredWriteResolution(session().database, intent),
  };
}

export function bindWrites(session: SessionReader<"writeConfirmationConnection" | "repositories">) {
  return {
    settleCancelledSave: (input: unknown) => {
      const connection = session().writeConfirmationConnection;
      connection.transaction(() => settleCancelledSave(connection, session().repositories(), input, (answer, { commit, checkpoint }, intent) => {
        assertAtomicCommitMatchesIntent(commit, answer.before);
        assertRecheckedCheckpointOwner({ run: answer.run, current: answer.before, nodeId: answer.recheck.nodeId }, checkpoint, commit);
        publishRechecked(connection, commit, checkpoint, { intent, attempt: answer.attempt });
      }));
    },
    commitWriteAttempt: (input: unknown, checkpointInput: unknown): AtomicWriteCommitReport => commitWriteAttempt(session().writeConfirmationConnection, input, checkpointInput),
    commitRecheckedParkedWrite: (input: unknown): AtomicWriteCommitReport => commitRecheckedParkedWrite(session().writeConfirmationConnection, input),
    settleResolvedParkedAbsence: (input: unknown): WriteIntentRecord => settleResolvedParkedAbsence(session().writeConfirmationConnection, input),
  } as const;
}
