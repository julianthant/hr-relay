import { resumeRunDeletionFiles, settleRunDeletionFiles } from "./run-deletion-files.js";
import { assertPristineQueuedRun, recoverCrashedRun, repairInterruptedWrite, releaseHeldSessionLeases, settleInterruptedWorker, type CrashRecoveryConnection } from "./crash-recovery.js";
import { settleLifecycleTerminalEvidence, terminalizeFailure, terminalizeSuccess, type TerminalizationConnection } from "./run-terminalization.js";
import { assertStoredTerminalDependencies, type StoredTerminalDependencyConnection } from "./stored-terminal-dependencies.js";
import { assertCurrentExecution, assertFailureMatchesRun, assertFailureWasCurrentExecution, assertResultMatchesRun, assertTerminalAuthorizationConsequence,
  assertTerminalAuthorizationMatchesRun, assertTerminalClaim, type ExecutionProofConnection } from "./terminal-evidence-checks.js";
import { insertFailure, insertRunResult, type TerminalResultWriter } from "./terminal-result-rows.js";
import { withReadSnapshot } from "./read-snapshots.js";
import { authorityWrite } from "./transaction-scope.js";
import { readEvidenceSchemaHash } from "./evidence-schema-conversion.js";
import { writeDuoCeremonyLease } from "../authority-repositories/duo-ceremony-leases.js";
import type { EvidenceSchemaOwner } from "../../../../models/storage/evidence-schema-admission.js";
import { readContinuationGate, validateRunContinuation } from "../run-continuation.js";
import { AuthenticatedRunContinuation } from "../run-continuation-delegation.js";
import type { RunRecord } from "../../../../models/run/record.js";
import { RunLifecycleCommandAuditRecordSchema } from "../../../../rules/commands/commands.js";
import type { RuntimeLifetimeLock } from "../../admission/lifetime-lock.js";
import { RunHeartbeatRequestSchema } from "../run-store-contracts.js";
import { FailureRecordSchema } from "../../../../models/trust/failure.js";
import { RunCheckpointRecordSchema } from "../../../../models/workflow/checkpoint.js";
import { DuoCeremonyLeaseRecordSchema } from "../../../../rules/sessions/duo-ceremony-lease.js";
import type { AnyWorkflowDescriptor } from "../../../../workflow-kit/workflow.js";
import { currentDelegationManifests, authenticateDescendantHome, delegationEdgeForChild, readDelegationInvocationEvidence } from "../delegation-authority.js";
import { authenticateFinishedEmergencyContactFilingRetry } from "../emergency-contact-filing-retry.js";
import type { FailureTerminalizationReport, SuccessTerminalizationReport } from "../run-terminal-contracts.js";
import { assertTerminalEvidenceOwner } from "../authority-run-evidence.js";
import type { SessionReader } from "./session.js";

export function bindExecutionProofConnection(session: SessionReader<"admission" | "delegationReads" | "repositories" | "runRows">): ExecutionProofConnection {
  return {
    holdDelegationSnapshot: () => session().delegationReads.holdSnapshot(),
    assertProfileRuntime: () => session().admission.assertProfileRuntime(),
    readRun: runId => session().runRows.read(runId),
    readSlot: id => session().repositories().workerSlots.get(id),
    authenticateHome: (run, workflow) => authenticateDescendantHome(session().repositories(), run, workflow),
    edgeForChild: (parentId, childId) => delegationEdgeForChild(session().repositories(), parentId, childId),
    readParent: id => session().repositories().runs.get(id),
  };
}

export function bindTerminalResultWriter(session: SessionReader<"database" | "transactionConnection">): TerminalResultWriter {
  return {
    prepare: sql => session().database.prepare(sql),
    write: (table, work) => authorityWrite(session().transactionConnection, table, work),
  };
}

export function bindTerminalResultProof(session: SessionReader<"repositories">): { validateContinuation(envelope: RunRecord["envelope"]): ReturnType<typeof validateRunContinuation> } {
  return {
    validateContinuation: (envelope: RunRecord["envelope"]) => validateRunContinuation(session().repositories(), envelope),
  };
}

export function bindStoredTerminalDependencyConnection(session: SessionReader<"database" | "nativeRows" | "repositories" | "terminalResultProof">): StoredTerminalDependencyConnection {
  return {
    prepare: sql => session().database.prepare(sql),
    continuation: envelope => AuthenticatedRunContinuation.authenticate(session().repositories(), envelope),
    currentManifests: (runId, version) => currentDelegationManifests(session().repositories(), runId, version),
    findInvocation: manifestId => session().repositories().lifecycleJournal.findDelegationInvocation(manifestId),
    readDelegationEvidence: (commandId, visited, cited) => readDelegationInvocationEvidence(session().repositories(), commandId, visited, cited),
    assertResultMatchesRun: (result, run) => assertResultMatchesRun(session().terminalResultProof, result, run),
    assertEvidenceOwner: result => assertTerminalEvidenceOwner(session().database, result),
    parseCheckpoint: row => session().nativeRows.parseNativeRow("run_checkpoints", row, RunCheckpointRecordSchema),
    readCheckpoint: key => session().nativeRows.readRecord("run_checkpoints", key, RunCheckpointRecordSchema),
    readGate: (envelope, nodeId) => readContinuationGate(session().repositories(), envelope, nodeId),
  };
}

export function bindCrashRecoveryConnection(session: SessionReader<"database" | "nativeRows" | "repositories" | "repositoryConnection" | "runRows" | "terminalResultWriter" | "terminalizationHooks" | "withAuthorityTransaction">): CrashRecoveryConnection {
  return {
    prepare: sql => session().database.prepare(sql),
    readRun: runId => session().runRows.read(runId),
    writeRun: run => session().runRows.write(run, "update"),
    authenticatePristineRetry: run => { authenticateFinishedEmergencyContactFilingRetry(session().repositories(), run); },
    transaction: work => session().withAuthorityTransaction(repositories => work({
      listIntents: runId => repositories.writeIntents.listByRun(runId),
      parkAttempt: input => repositories.writeIntents.parkAttempt(input),
      parkRecheck: input => repositories.writeIntents.parkRecheck(input),
      withdrawAbsence: (input, lock) => repositories.writeIntents.withdrawAbsence(input, lock),
      getWriteAttempt: id => repositories.writeAttempts.get(id),
      authenticateRetry: run => { authenticateFinishedEmergencyContactFilingRetry(repositories, run); },
      writeRunIds: envelope => AuthenticatedRunContinuation.authenticate(repositories, envelope).writeRunIds(),
      exclusiveLeases: repositories.exclusiveSessionLeases,
    })),
    parseDuo: row => session().nativeRows.parseNativeRow("auth_leases", row, DuoCeremonyLeaseRecordSchema),
    writeDuo: lease => writeDuoCeremonyLease(session().repositoryConnection(), lease, "update"),
    assertAuthorizationMatchesRun: assertTerminalAuthorizationMatchesRun,
    assertAuthorizationConsequence: (authorization, run) => assertTerminalAuthorizationConsequence(session().terminalResultWriter, authorization, run),
    insertFailure: failure => insertFailure(session().terminalResultWriter, failure),
    insertRunResult: (result, run) => insertRunResult(session().terminalResultWriter, result, run),
    afterFailureStorageStep: step => { session().terminalizationHooks?.afterFailureStorageStep?.(step); },
  };
}

export function bindTerminalizationConnection(session: SessionReader<"database" | "executionProofConnection" | "nativeRows" | "repositories" | "runRows" | "storedTerminalDependencyConnection" | "terminalResultProof" | "terminalResultWriter" | "terminalizationHooks" | "withAuthorityTransaction">): TerminalizationConnection {
  return {
    transaction: work => session().withAuthorityTransaction(repositories => work({
      listWriteIntents: runId => repositories.writeIntents.listByRun(runId),
      parkRecheck: input => repositories.writeIntents.parkRecheck(input),
      getWriteAttempt: id => repositories.writeAttempts.get(id),
      getCommand: id => repositories.commands.get(id),
      getAudit: id => repositories.commandAudits.get(id),
      getLifecycleCommand: id => repositories.lifecycleJournal.getCommand(id),
    })),
    readRun: runId => session().runRows.read(runId),
    writeRun: run => session().runRows.write(run, "update"),
    readFailure: id => session().nativeRows.readRecord("run_failures", id, FailureRecordSchema),
    readResult: id => session().repositories().runResults.get(id),
    readLifecycleAudit: id => session().nativeRows.readRecord("command_audits", id, RunLifecycleCommandAuditRecordSchema),
    assertAuthorizationMatchesRun: assertTerminalAuthorizationMatchesRun,
    assertAuthorizationConsequence: (authorization, run) => assertTerminalAuthorizationConsequence(session().terminalResultWriter, authorization, run),
    assertFailureMatchesRun,
    assertFailureWasCurrentExecution,
    assertTerminalClaim: (run, version, claim) => assertTerminalClaim(session().executionProofConnection, run, version, claim),
    assertResultMatchesRun: (result, run) => assertResultMatchesRun(session().terminalResultProof, result, run),
    assertStoredTerminalDependencies: (result, run) => assertStoredTerminalDependencies(session().storedTerminalDependencyConnection, result, run),
    insertFailure: failure => insertFailure(session().terminalResultWriter, failure),
    insertRunResult: (result, run) => insertRunResult(session().terminalResultWriter, result, run),
    assertTerminalEvidenceOwner: result => assertTerminalEvidenceOwner(session().database, result),
    afterFailureStorageStep: step => { session().terminalizationHooks?.afterFailureStorageStep?.(step); },
    afterSuccessStorageStep: step => { session().terminalizationHooks?.afterSuccessStorageStep?.(step); },
  };
}

export function bindRunLifecycle(session: SessionReader<"admission" | "assertOpen" | "crashRecoveryConnection" | "database"
  | "executionProofConnection" | "readSnapshotConnection" | "runDeletionFileConnection" | "terminalizationConnection"
  | "withAuthorityReadSnapshot" | "withAuthorityTransaction">) {
  return {
    evidenceSchemaHash: (owner: EvidenceSchemaOwner, source: unknown, sourceSchemaHash: string, currentSchemaHash: string): string => {
      session().assertOpen();
      if (sourceSchemaHash === currentSchemaHash) return sourceSchemaHash;
      return withReadSnapshot(session().readSnapshotConnection, () => readEvidenceSchemaHash(session().database, session().admission, { owner, source, sourceSchemaHash, currentSchemaHash }));
  },
    assertPristineQueuedRun: (runId: string, expectedVersion: number): void => {
      assertPristineQueuedRun(session().crashRecoveryConnection, runId, expectedVersion);
  },
    settleInterruptedWorker: (lock: RuntimeLifetimeLock, workerId: string, now: string) => settleInterruptedWorker(session().crashRecoveryConnection, lock, workerId, now),
    releaseHeldSessionLeases: (lock: RuntimeLifetimeLock, now: string) => releaseHeldSessionLeases(session().crashRecoveryConnection, lock, now),
    repairInterruptedWrite: (runId: string, lock: RuntimeLifetimeLock) => session().withAuthorityTransaction(repositories => {
      const run = repositories.runs.get(runId);
      if (run === undefined) throw new Error("crash-recovery-claim-changed");
      authenticateFinishedEmergencyContactFilingRetry(repositories, run);
      repairInterruptedWrite(repositories, run, lock);
    }),
    recoverCrashedRun: (input: unknown, lock: RuntimeLifetimeLock): RunRecord => recoverCrashedRun(session().crashRecoveryConnection, input, lock),
    terminalizeFailure: (descriptor: AnyWorkflowDescriptor | undefined, input: unknown): FailureTerminalizationReport => terminalizeFailure(session().terminalizationConnection, descriptor, input),
    settleLifecycleTerminalEvidence: (commandId: string): void => {
      settleLifecycleTerminalEvidence(session().terminalizationConnection, commandId);
  },
    terminalizeSuccess: (input: unknown, factoryAuthorization?: object): SuccessTerminalizationReport => terminalizeSuccess(session().terminalizationConnection, input, factoryAuthorization),
    resumeRunDeletionFiles: (): number => resumeRunDeletionFiles(session().runDeletionFileConnection),
    settleRunDeletionFiles: (input: unknown): "complete" => settleRunDeletionFiles(session().runDeletionFileConnection, input),
    assertCurrentExecution: (input: unknown): void => {
      const request = RunHeartbeatRequestSchema.pick({ runId: true, claim: true }).parse(input);
      session().withAuthorityReadSnapshot(() => assertCurrentExecution(session().executionProofConnection, request.runId, request.claim));
  },
  } as const;
}
