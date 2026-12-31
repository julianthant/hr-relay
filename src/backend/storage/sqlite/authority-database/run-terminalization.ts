import { z } from "zod";
import { completionFromAuthorization } from "../../../../models/run/completion.js";
import { RunRecordSchema, runTransitionViolation, type RunRecord } from "../../../../models/run/record.js";
import { createRunTerminalEvidenceResult, deriveTerminalFailureDigest, type RunResultRecord } from "../../../../models/run/result.js";
import { TerminalAuthorizationRecordSchema, type TerminalAuthorizationRecord } from "../../../../models/run/terminal-authorization.js";
import type { RunClaimTokenSchema } from "../../../../models/run/worker.js";
import type { FailureRecord } from "../../../../models/trust/failure.js";
import { RunLifecycleCommandAuditRecordSchema, RunLifecycleCommandRecordSchema, type CommandAuditRecord } from "../../../../rules/commands/commands.js";
import { lifecycleCommandId } from "../../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { authenticateParkedWriteRecheck } from "../../../../rules/write-safety/parked-resolution.js";
import { assertWorkflowRunResultAuthorization, descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../../workflow-kit/workflow.js";
import type { AuthorityRepositories, AuthorityTerminalizationHooks } from "../authority-repositories.js";
import { FailureTerminalizationReportSchema, FailureTerminalizationRequestSchema, SuccessTerminalizationReportSchema,
  SuccessTerminalizationRequestSchema, type FailureTerminalizationReport, type SuccessTerminalizationReport } from "../run-terminal-contracts.js";

type FailureRequest = z.infer<typeof FailureTerminalizationRequestSchema>;
type SuccessRequest = z.infer<typeof SuccessTerminalizationRequestSchema>;
const TERMINAL_EVIDENCE_OPERATIONS = new Set(["transition", "terminalize", "requeue", "recover-crash"]);

type TerminalizationRepositories = Readonly<{
  listWriteIntents: AuthorityRepositories["writeIntents"]["listByRun"];
  parkRecheck: AuthorityRepositories["writeIntents"]["parkRecheck"];
  getWriteAttempt: AuthorityRepositories["writeAttempts"]["get"];
  getCommand: AuthorityRepositories["commands"]["get"];
  getAudit(id: string): CommandAuditRecord | undefined;
  getLifecycleCommand: AuthorityRepositories["lifecycleJournal"]["getCommand"];
}>;

export type TerminalizationConnection = Readonly<{
  transaction<T>(work: (repositories: TerminalizationRepositories) => T): T;
  readRun(runId: string): RunRecord | undefined;
  writeRun(run: RunRecord): void;
  readFailure(failureId: string): FailureRecord | undefined;
  readResult: AuthorityRepositories["runResults"]["get"];
  readLifecycleAudit(commandId: string): z.infer<typeof RunLifecycleCommandAuditRecordSchema> | undefined;
  assertAuthorizationMatchesRun(authorization: TerminalAuthorizationRecord, run: RunRecord): void;
  assertAuthorizationConsequence(authorization: TerminalAuthorizationRecord, run: RunRecord): void;
  assertFailureMatchesRun(failure: FailureRecord, current: RunRecord, descriptor: AnyWorkflowDescriptor): void;
  assertFailureWasCurrentExecution(failure: FailureRecord, current: RunRecord): void;
  assertTerminalClaim(current: RunRecord, expectedVersion: number, claim: z.infer<typeof RunClaimTokenSchema>): void;
  assertResultMatchesRun(result: RunResultRecord, current: RunRecord): void;
  assertStoredTerminalDependencies(result: RunResultRecord, current: RunRecord): void;
  insertFailure(record: FailureRecord): void;
  insertRunResult(result: RunResultRecord, run: RunRecord): void;
  assertTerminalEvidenceOwner(result: RunResultRecord): void;
  afterFailureStorageStep: NonNullable<AuthorityTerminalizationHooks["afterFailureStorageStep"]>;
  afterSuccessStorageStep: NonNullable<AuthorityTerminalizationHooks["afterSuccessStorageStep"]>;
}>;

function completionAuthorization(run: RunRecord): TerminalAuthorizationRecord | undefined {
  if (run.completion === undefined) return undefined;
  const { schemaVersion: _version, ...settlement } = run.completion;
  return TerminalAuthorizationRecordSchema.parse({ ...settlement, runId: run.envelope.runId,
    workflowId: run.envelope.workflow, attempt: run.envelope.attempt,
    descriptorVersion: run.envelope.descriptorVersion, contractFingerprint: run.envelope.contractFingerprint });
}

function replayFailure(
  connection: Pick<TerminalizationConnection, "assertAuthorizationConsequence">,
  request: FailureRequest,
  current: RunRecord,
  prior: Readonly<{ existingAuthorization: TerminalAuthorizationRecord | undefined; existing: FailureRecord | undefined; existingResult: RunResultRecord | undefined }>,
): FailureTerminalizationReport {
  const { existingAuthorization, existing, existingResult } = prior;
  if (existingAuthorization === undefined || existing === undefined || existingResult === undefined) {
    throw new Error(`run ${request.failure.runId} has a partial failure terminal settlement`);
  }
  if (canonicalJsonStringify(existingAuthorization)
    !== canonicalJsonStringify(request.authorization)) {
    throw new Error(
      `run ${request.failure.runId} terminal authorization does not match the original pre-terminal claim`,
    );
  }
  if (canonicalJsonStringify(existing) !== canonicalJsonStringify(request.failure)) {
    throw new Error(`failure ${request.failure.failureId} already exists with different content`);
  }
  const expectedResult = createRunTerminalEvidenceResult(current, {
    kind: "failed-evidence", authorization: request.authorization,
    failureDigest: deriveTerminalFailureDigest(request.failure),
  });
  if (canonicalJsonStringify(existingResult) !== canonicalJsonStringify(expectedResult)) throw new Error("terminal-failure-result-mismatch");
  connection.assertAuthorizationConsequence(existingAuthorization, current);
  if (current.lifecycle.state !== "terminal"
    || current.lifecycle.errorSummary !== request.failure.summary
    || current.lifecycle.diagnosticSafetyVersion !== request.failure.diagnosticSafetyVersion) {
    throw new Error(`failure ${request.failure.failureId} exists without its exact terminal run transition`);
  }
  return FailureTerminalizationReportSchema.parse({
    state: "replayed",
    authorization: existingAuthorization,
    failure: existing,
    result: existingResult,
    run: current,
  });
}

function preserveReadBackFailure(
  repositories: Pick<TerminalizationRepositories, "listWriteIntents" | "parkRecheck" | "getWriteAttempt" | "getCommand" | "getAudit">,
  request: FailureRequest, current: RunRecord, terminal: RunRecord,
): void {
  const intents = repositories.listWriteIntents(current.envelope.runId).filter(intent =>
    intent.status === "parked" && intent.recheck?.nodeId === current.envelope.startAt);
  const intent = intents[0];
  if (intents.length !== 1 || intent?.status !== "parked" || intent.recheck === undefined) {
    throw new Error("read-back-failure-request-unavailable");
  }
  const { command, attempt } = authenticateParkedWriteRecheck(intent, repositories.getWriteAttempt(intent.currentAttemptId),
    repositories.getCommand(intent.recheck.commandId), repositories.getAudit(intent.recheck.auditId));
  if (command.type !== "fail-read-back" || attempt.outcome.state !== "parked"
    || String(lifecycleCommandId("read-back-failure", command.commandId)) !== request.failure.failureId
    || request.failure.traceId !== current.envelope.traceId || request.failure.nodeId !== intent.recheck.nodeId || request.failure.taskId !== intent.taskId
    || canonicalJsonStringify(request.failure.writeAuthorityReason) !== canonicalJsonStringify(attempt.outcome.authorityReason)) {
    throw new Error("read-back-failure-reason-unproved");
  }
  repositories.parkRecheck({ writeIntentId: intent.writeIntentId, generation: intent.generation,
    expectedVersion: intent.version, commandId: command.commandId, code: intent.parkedCode,
    message: intent.message, authorityReason: intent.authorityReason, now: terminal.updatedAt });
}

function failureTransition(connection: Pick<TerminalizationConnection, "assertAuthorizationConsequence">, request: FailureRequest, current: RunRecord): RunRecord {
  const { pause: _pause, ...settled } = current;
  const terminal = RunRecordSchema.parse({
    ...settled,
    completion: completionFromAuthorization(request.authorization),
    lifecycle: {
      state: "terminal",
      outcome: "failed",
      endedAt: request.authorization.authorizedAt,
      failureId: request.failure.failureId,
      ...(request.failure.diagnosticSafetyVersion === undefined
        ? {}
        : { diagnosticSafetyVersion: request.failure.diagnosticSafetyVersion }),
      errorSummary: request.failure.summary,
    },
    version: current.version + 1,
    updatedAt: request.authorization.authorizedAt,
  });
  const violation = runTransitionViolation(current.lifecycle, terminal.lifecycle);
  if (violation !== undefined) throw new Error(`run ${request.failure.runId}: ${violation}`);
  connection.assertAuthorizationConsequence(request.authorization, terminal);
  return terminal;
}

function assertExecutedFailure(connection: TerminalizationConnection, { failure }: FailureRequest, current: RunRecord, descriptor: AnyWorkflowDescriptor | undefined): void {
  if (descriptor === undefined) throw new Error(`failure ${failure.failureId} has no workflow definition`);
  descriptorRuntimeNodes(descriptor);
  connection.assertFailureMatchesRun(failure, current, descriptor);
  connection.assertFailureWasCurrentExecution(failure, current);
}

export function terminalizeFailure(connection: TerminalizationConnection, descriptor: AnyWorkflowDescriptor | undefined, input: unknown): FailureTerminalizationReport {
  const request = FailureTerminalizationRequestSchema.parse(input);
  return connection.transaction(repositories => {
    const current = connection.readRun(request.failure.runId);
    if (current === undefined) throw new Error(`run ${request.failure.runId} does not exist`);
    connection.assertAuthorizationMatchesRun(request.authorization, current);
    const existingAuthorization = completionAuthorization(current);
    const existing = connection.readFailure(request.failure.failureId);
    const existingResult = connection.readResult(request.failure.runId);
    if (existingAuthorization !== undefined || existing !== undefined || existingResult !== undefined) {
      return replayFailure(connection, request, current, { existingAuthorization, existing, existingResult });
    }
    if (current.lifecycle.state === "terminal") {
      throw new Error(`run ${request.failure.runId} is already terminal without failure ${request.failure.failureId}`);
    }
    const recorded = request.failure.code === "RUN_READ_BACK_FAILED";
    if (!recorded) assertExecutedFailure(connection, request, current, descriptor);
    connection.assertTerminalClaim(current, request.authorization.expectedVersion, request.authorization.claim);
    const terminal = failureTransition(connection, request, current);
    if (recorded) preserveReadBackFailure(repositories, request, current, terminal);
    connection.insertFailure(request.failure);
    connection.afterFailureStorageStep("failure");
    const result = createRunTerminalEvidenceResult(terminal, {
      kind: "failed-evidence", authorization: request.authorization,
      failureDigest: deriveTerminalFailureDigest(request.failure),
    });
    connection.insertRunResult(result, terminal);
    connection.afterFailureStorageStep("result");
    connection.writeRun(terminal);
    connection.afterFailureStorageStep("run");
    return FailureTerminalizationReportSchema.parse({
      state: "applied",
      authorization: request.authorization,
      failure: request.failure,
      result,
      run: terminal,
    });
  });
}

export function settleLifecycleTerminalEvidence(connection: TerminalizationConnection, commandId: string): void {
  connection.transaction((repositories) => {
    const command = RunLifecycleCommandRecordSchema.parse(repositories.getLifecycleCommand(commandId));
    const audit = RunLifecycleCommandAuditRecordSchema.parse(connection.readLifecycleAudit(commandId));
    if (canonicalJsonStringify(audit.request) !== canonicalJsonStringify(command) || audit.result.kind !== "run") throw new Error("terminal-evidence-command-audit-mismatch");
    const run = connection.readRun(audit.result.runId);
    if (run === undefined) throw new Error("terminal-evidence-run-missing");
    if (run.lifecycle.state !== "terminal" || run.lifecycle.outcome === "done" || run.lifecycle.outcome === "failed" || run.lifecycle.outcome === "interrupted") return;
    if (run.version !== audit.result.appliedVersion) throw new Error("terminal-evidence-run-version-mismatch");
    const request = z.record(z.string(), z.unknown()).parse(command.request);
    if (request.runId !== run.envelope.runId || !TERMINAL_EVIDENCE_OPERATIONS.has(command.operation)) throw new Error("terminal-evidence-command-target-mismatch");
    const result = createRunTerminalEvidenceResult(run, {
      kind: "lifecycle-evidence", outcome: run.lifecycle.outcome,
      commandId: command.commandId, auditId: audit.auditId,
      requestFingerprint: command.requestFingerprint, appliedVersion: audit.result.appliedVersion,
    });
    const existing = connection.readResult(result.runId);
    if (existing === undefined) connection.insertRunResult(result, RunRecordSchema.parse({ ...run, version: audit.result.appliedVersion, updatedAt: result.createdAt }));
    else if (canonicalJsonStringify(existing) !== canonicalJsonStringify(result)) throw new Error("terminal-evidence-result-mismatch");
    connection.assertTerminalEvidenceOwner(result);
  });
}

function replaySuccess(
  connection: Pick<TerminalizationConnection, "assertAuthorizationConsequence">,
  request: SuccessRequest,
  current: RunRecord,
  prior: Readonly<{ existingAuthorization: TerminalAuthorizationRecord | undefined; existingResult: RunResultRecord | undefined }>,
): SuccessTerminalizationReport {
  const { existingAuthorization, existingResult } = prior;
  if (existingAuthorization === undefined || existingResult === undefined) {
    throw new Error(`run ${request.result.runId} has a partial completion/result settlement`);
  }
  if (canonicalJsonStringify(existingAuthorization)
    !== canonicalJsonStringify(request.authorization)) {
    throw new Error(
      `run ${request.result.runId} terminal authorization does not match the original pre-terminal claim`,
    );
  }
  if (canonicalJsonStringify(existingResult) !== canonicalJsonStringify(request.result)) {
    throw new Error(`run result ${request.result.runId} already exists with different content`);
  }
  connection.assertAuthorizationConsequence(existingAuthorization, current);
  return SuccessTerminalizationReportSchema.parse({
    state: "replayed",
    authorization: existingAuthorization,
    result: existingResult,
    run: current,
  });
}

function successTransition(connection: Pick<TerminalizationConnection, "assertAuthorizationConsequence">, request: SuccessRequest, current: RunRecord): RunRecord {
  const { pause: _pause, ...settled } = current;
  const terminal = RunRecordSchema.parse({
    ...settled,
    completion: completionFromAuthorization(request.authorization),
    lifecycle: {
      state: "terminal",
      outcome: "done",
      endedAt: request.authorization.authorizedAt,
    },
    version: current.version + 1,
    updatedAt: request.authorization.authorizedAt,
  });
  const violation = runTransitionViolation(current.lifecycle, terminal.lifecycle);
  if (violation !== undefined) throw new Error(`run ${request.result.runId}: ${violation}`);
  connection.assertAuthorizationConsequence(request.authorization, terminal);
  return terminal;
}
export function terminalizeSuccess(connection: TerminalizationConnection, input: unknown, factoryAuthorization?: object): SuccessTerminalizationReport {
  const request = SuccessTerminalizationRequestSchema.parse(input);
  return connection.transaction(() => {
    const current = connection.readRun(request.result.runId);
    if (current === undefined) throw new Error(`run ${request.result.runId} does not exist`);
    connection.assertResultMatchesRun(request.result, current);
    connection.assertAuthorizationMatchesRun(request.authorization, current);
    const existingAuthorization = completionAuthorization(current);
    const existingResult = connection.readResult(request.result.runId);
    if (existingAuthorization !== undefined || existingResult !== undefined) {
      return replaySuccess(connection, request, current, { existingAuthorization, existingResult });
    }
    if (current.lifecycle.state === "terminal") {
      throw new Error(`run ${request.result.runId} is already terminal without a result`);
    }
    if (current.lifecycle.state !== "running") {
      throw new Error(`run ${request.result.runId} is ${current.lifecycle.state}; only running may finish done`);
    }
    assertWorkflowRunResultAuthorization(factoryAuthorization, request.result, current);
    connection.assertStoredTerminalDependencies(request.result, current);
    connection.assertTerminalClaim(
      current,
      request.authorization.expectedVersion,
      request.authorization.claim,
    );
    const terminal = successTransition(connection, request, current);
    connection.insertRunResult(request.result, terminal);
    connection.afterSuccessStorageStep("result");
    connection.writeRun(terminal);
    connection.afterSuccessStorageStep("run");
    return SuccessTerminalizationReportSchema.parse({
      state: "applied",
      authorization: request.authorization,
      result: request.result,
      run: terminal,
    });
  });
}
