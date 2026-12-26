import { RunContinuationRefusedError, captureRunContinuation, validateRunContinuation } from "./run-continuation.js";
import { authenticateRunGateResume, authenticateRunPriority } from "./delegation-root-authority.js";
import { provesWriteAnswer } from "./write-answer-authority.js";
import type { z } from "zod";
import type { RunRecord } from "../../../models/run/record.js";
import { RunResultRecordSchema, isRunPreviewSchemaHash, readRunPreviewResult, terminalEvidenceResult } from "../../../models/run/result.js";
import { delegationChildInputFingerprint } from "../../../models/workflow/delegation.js";
import { retainedRunProtectedBindings, valueFreeProtectedData } from "../../../models/write-safety/protected-input.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { displayPreview, displayResult } from "./preview-result.js";
import { authenticateDelegationRefresh } from "./delegation-refresh.js";
import type { DelegationManifest, DependencyRecord } from "../../../rules/workflow/dependencies.js";
import { type DelegationInvocationRequestSchema, DelegationRetryRequestSchema } from "./delegation-contracts.js";
import type { AuthorityRepositories } from "./authority-repositories.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { CanonicalCreateRunRequestSchema, CanonicalRetrySourceRequestSchema, CanonicalRecoverRunRequestSchema, CanonicalPauseRequestSchema } from "./run-store-contracts.js";
import { assertCanonicalRunCommandScope } from "./command-record-row.js";

export function authenticateOperatorSource(repositories: AuthorityRepositories, source: NonNullable<ReturnType<AuthorityRepositories["commands"]["get"]>>,
  audit = repositories.commandAudits.findByCommand(source.commandId)) {
  if (source.requestedBy !== LOCAL_OPERATOR_ACTOR_ID) throw new Error("delegation-operator-source-unavailable");
  if (audit === undefined) {
    assertCanonicalRunCommandScope(repositories, source);
    return;
  }
  if (audit.result.state !== "applied" || audit.result.commandId !== source.commandId || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(source)) {
    throw new Error("delegation-operator-source-unavailable");
  }
  return audit;
}

export function childTerminalSettlement(child: RunRecord, repositories: AuthorityRepositories) {
  return readChildTerminalSettlement(child,() => repositories.runResults.get(child.envelope.runId));
}

function previewMember(child: RunRecord, dependency: DependencyRecord) {
  return child.envelope.dryRun && child.completion?.kind === "done" && dependency.state === "satisfied";
}

function matchesCompletion(child: RunRecord, appliedVersion: number) {
  return child.completion !== undefined && child.completion.expectedVersion + 1 === appliedVersion;
}

export function memberSettlement(repositories: AuthorityRepositories, child: RunRecord, dependency: DependencyRecord, display: boolean) {
  const { runId } = child.envelope;
  const optional = display && previewMember(child, dependency);
  const read = () => dependency.settlement === undefined ? repositories.runResults.getInitialSettlement(runId)
    : repositories.runResults.getSettlement(runId, dependency.settlement.appliedVersion);
  const retained = dependency.state === "active" ? undefined : optional ? displayResult(read) : read();
  const settledRun = retained?.run ?? child;
  const settlement = dependency.settlement;
  if (settlement !== undefined && (settledRun.delegationRefresh?.commandId !== settlement.commandId
    || retained === undefined && (!optional || !matchesCompletion(child, settlement.appliedVersion)))) {
    throw new Error("delegation-dependency-settlement-unavailable");
  }
  authenticateDelegationRefresh(repositories, settledRun);
  const terminal = readChildTerminalSettlement(settledRun, () => optional ? retained?.result : retained?.result ?? repositories.runResults.get(runId), optional);
  return settlementEvidence(settledRun, terminal, optional);
}

function settlementEvidence(settledRun: RunRecord, terminal: ReturnType<typeof readChildTerminalSettlement>, optional: boolean) {
  const unavailable = optional && terminal === undefined;
  const digest = unavailable && settledRun.completion?.kind === "done" ? settledRun.completion.resultDigest : terminal?.result.resultDigest;
  return { settledRun, terminal, digest, unavailable };
}

export function readChildTerminalSettlement(child: RunRecord, readResult: () => z.infer<typeof RunResultRecordSchema> | undefined, display = false):
  | Readonly<{ state: "satisfied"; kind: "ordinary" | "preview"; preview?: ReturnType<typeof readRunPreviewResult>; result: z.infer<typeof RunResultRecordSchema> }>
  | Readonly<{ state: "failed" | "cancelled"; kind: "terminal-evidence"; result: z.infer<typeof RunResultRecordSchema> }>
  | undefined {
  if (child.lifecycle.state !== "terminal" || !["done", "failed", "cancelled"].includes(child.lifecycle.outcome)) return undefined;
  const stored = readResult();
  if (stored === undefined && display) return undefined;
  if (stored === undefined) throw new Error("delegation-child-terminal-evidence-unavailable");
  const result = RunResultRecordSchema.parse(stored), evidence = terminalEvidenceResult(result);
  if (result.runId !== child.envelope.runId || result.workflowId !== child.envelope.workflow || result.attempt !== child.envelope.attempt
    || result.descriptorVersion !== child.envelope.descriptorVersion || result.contractFingerprint !== child.envelope.contractFingerprint
    || result.configSnapshotId !== child.envelope.configSnapshotId || result.configFingerprint !== child.envelope.configFingerprint) throw new Error("delegation-child-terminal-evidence-mismatch");
  if (child.lifecycle.outcome === "done") {
    if (child.completion?.kind !== "done" || child.completion.resultDigest !== result.resultDigest || evidence !== undefined) throw new Error("delegation-child-terminal-evidence-mismatch");
    const preview = display ? displayPreview(result) : readRunPreviewResult(result);
    if (display && preview === undefined && isRunPreviewSchemaHash(result.resultSchemaHash)) return undefined;
    if (preview !== undefined && !child.envelope.dryRun) throw new Error("delegation-child-result-schema-mismatch");
    return preview === undefined ? { state: "satisfied", kind: "ordinary", result }
      : { state: "satisfied", kind: "preview", preview, result };
  }
  if (child.lifecycle.outcome === "failed") {
    if (evidence?.kind !== "failed-evidence" || child.completion?.kind !== "failed"
      || evidence.authorization.failureId !== child.lifecycle.failureId) throw new Error("delegation-child-terminal-evidence-mismatch");
    return { state: "failed", kind: "terminal-evidence", result };
  }
  if (evidence?.kind !== "lifecycle-evidence" || evidence.outcome !== "cancelled") throw new Error("delegation-child-terminal-evidence-mismatch");
  return { state: "cancelled", kind: "terminal-evidence", result };
}

export function captureDelegationResume(repositories: AuthorityRepositories, runId: string) {
  return manualRetryEvidence(repositories, repositories.dependencies.groups(runId));
}

export function manualRetryEvidence(repositories: AuthorityRepositories, groups: ReturnType<AuthorityRepositories["dependencies"]["groups"]>) {
  const evidence = [];
  for (const { manifest, group } of groups) {
    if (manifest.join === "none" || manifest.policy.afterChildRetry !== "manual-parent-resume") continue;
    for (const member of group.children) {
      if (member.attempt !== "retry") continue;
      const terminal = childTerminalSettlement(member.child, repositories);
      if (terminal === undefined || member.dependency.state === "active") return undefined;
      evidence.push({ dependencyId: member.dependency.dependencyId, childRunId: member.child.envelope.runId,
        childAttempt: member.child.envelope.attempt, resultDigest: terminal.result.resultDigest });
    }
  }
  return evidence;
}

export function delegationResumeCommandId(sourceCommandId: string, evidence: NonNullable<ReturnType<typeof captureDelegationResume>>) {
  return lifecycleCommandId("operator-resume", evidence.length === 0 ? sourceCommandId : { commandId: sourceCommandId, delegationResumed: evidence });
}

export function authenticateDelegationResume(repositories: AuthorityRepositories, request: { commandId: string; runId: string; expectedVersion: number },
  evidence: NonNullable<ReturnType<typeof captureDelegationResume>>) {
  const sources = repositories.commands.listRunResumes(request.runId, request.expectedVersion)
    .filter(source => delegationResumeCommandId(source.commandId, evidence) === request.commandId);
  if (sources.length > 1) throw new Error("delegation-resume-authority-ambiguous");
  const source = sources[0];
  if (source === undefined) return false;
  const audit = authenticateOperatorSource(repositories, source);
  if (source.family !== "run" || source.type !== "resume" || source.target.runId !== request.runId || source.target.expectedVersion !== request.expectedVersion
    || audit !== undefined && !audit.versionChanges.some(change => change.target.family === "run" && change.target.runId === request.runId
      && change.before === request.expectedVersion && change.after === request.expectedVersion + 1)) throw new Error("delegation-resume-binding-mismatch");
  return true;
}

export function readManualDelegationResume(repositories: AuthorityRepositories, parent: RunRecord) {
  const evidence = captureDelegationResume(repositories, parent.envelope.runId);
  if (evidence === undefined || evidence.length === 0) return;
  return readAppliedDelegationResume(repositories, parent, evidence);
}

export function readAppliedDelegationResume(repositories: AuthorityRepositories, parent: RunRecord,
  evidence: NonNullable<ReturnType<typeof captureDelegationResume>>) {
  const issue = repositories.lifecycleJournal.findRunResume(parent.envelope.runId, parent.version);
  if (issue === undefined || issue.result.kind !== "run") return;
  const request = CanonicalPauseRequestSchema.parse(issue.request.request);
  if (request.runId !== parent.envelope.runId || issue.result.runId !== parent.envelope.runId
    || issue.result.appliedVersion !== request.expectedVersion + 1 || issue.result.appliedVersion > parent.version
    || !authenticateDelegationResume(repositories, request, evidence)) return;
  const sources = repositories.commands.listRunResumes(request.runId, request.expectedVersion)
    .filter(source => delegationResumeCommandId(source.commandId, evidence) === request.commandId);
  const source = sources.length === 1 ? sources[0] : undefined;
  if (source === undefined || authenticateOperatorSource(repositories, source) === undefined)
    throw new RunContinuationRefusedError("delegation-resume-source-audit-unavailable");
  return { commandId: request.commandId, evidence };
}

export function resolveDelegationRetry(repositories: AuthorityRepositories, manifest: DelegationManifest,
  invocation: z.infer<typeof DelegationInvocationRequestSchema>, original: RunRecord, dependencyId: string) {
  let child = original;
  const history = [original.envelope.runId];
  for (;;) {
    if (history.length > 32) throw new Error("delegation-retry-history-limit");
    const commandId = lifecycleCommandId("delegation-retry", { dependencyId, previousRunId: child.envelope.runId });
    const command = repositories.lifecycleJournal.getCommand(commandId);
    if (command === undefined) return { child, history, attempt: child === original ? "original" as const : "retry" as const };
    const audit = repositories.lifecycleJournal.findAuditByCommand(commandId);
    if (!("kind" in command) || command.kind !== "run-lifecycle" || command.operation !== "delegation-retry"
      || audit === undefined || !("kind" in audit) || audit.kind !== "run-lifecycle"
      || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(command)) throw new Error("delegation-retry-authority-unavailable");
    const retry = DelegationRetryRequestSchema.parse(command.request);
    const parent = repositories.runs.get(manifest.parentRunId), next = repositories.runs.get(retry.replacementRunId);
    const terminal = childTerminalSettlement(child, repositories);
    const source = repositories.commands.get(retry.sourceCommandId);
    const sourceAudit = repositories.commandAudits.findByCommand(retry.sourceCommandId);
    if (source !== undefined) authenticateOperatorSource(repositories, source, sourceAudit);
    const continued = retry.continuationOwner === undefined ? undefined
      : authenticateContinuationRetryOwner(repositories, child, retry.continuationOwner, retry.sourceCommandId);
    const expectedOperation = continued !== undefined || source?.family === "run" && source.type === "recover-run" ? "recover" : "retry";
    const lifecycleId = continued === undefined ? lifecycleCommandId(expectedOperation === "recover" ? "operator-recover-run" : "operator-retry", retry.sourceCommandId)
      : lifecycleCommandId("continuation-child-retry", { ownerRunId: continued.current.envelope.runId, previousRunId: child.envelope.runId });
    const lifecycle = repositories.lifecycleJournal.getCommand(lifecycleId);
    const lifecycleAudit = lifecycle === undefined ? undefined : repositories.lifecycleJournal.findAuditByCommand(lifecycle.commandId);
    const lifecycleRequest = lifecycle === undefined || !("kind" in lifecycle) || lifecycle.kind !== "run-lifecycle" ? undefined : (expectedOperation === "recover" ? CanonicalRecoverRunRequestSchema : CanonicalRetrySourceRequestSchema).parse(lifecycle.request);
    if (parent === undefined || parent.version < retry.parentVersion || terminal === undefined || terminal.state === "satisfied"
      || retry.commandId !== commandId || retry.manifestId !== manifest.manifestId || retry.dependencyId !== dependencyId
      || retry.invocationCommandId !== invocation.commandId || retry.planFingerprint !== manifest.manifestFingerprint
      || canonicalJsonStringify(retry.policy) !== canonicalJsonStringify(manifest.policy)
      || retry.originalRunId !== original.envelope.runId || retry.originalAttempt !== original.envelope.attempt
      || retry.previousRunId !== child.envelope.runId || retry.previousAttempt !== child.envelope.attempt || retry.resultDigest !== terminal.result.resultDigest
      || source === undefined || (sourceAudit !== undefined && (sourceAudit.result.state !== "applied" || canonicalJsonStringify(sourceAudit.request) !== canonicalJsonStringify(source)))
      || lifecycleRequest?.runId !== child.envelope.runId || lifecycleRequest.expectedVersion > child.version
      || lifecycleRequest.sourceCommandId !== source.commandId
      || canonicalJsonStringify(lifecycleRequest.continuationOwner ?? null) !== canonicalJsonStringify(retry.continuationOwner ?? null)
      || (continued === undefined && (source.family !== "run" || source.type !== (expectedOperation === "recover" ? "recover-run" : "retry") || source.target.runId !== child.envelope.runId
        || lifecycleRequest.expectedVersion !== source.target.expectedVersion))
      || sourceAudit !== undefined && !sourceAudit.versionChanges.some(change => change.target.family === "run" && change.target.runId === retry.replacementRunId && change.before === 0 && (change.after === 1 || repositories.lifecycleJournal.findDelegationParentHold(retry.replacementRunId,retry.sourceCommandId,change.after) !== undefined))
      || lifecycle === undefined || !("kind" in lifecycle) || lifecycle.kind !== "run-lifecycle" || lifecycle.operation !== expectedOperation
      || lifecycleAudit === undefined || !("kind" in lifecycleAudit) || lifecycleAudit.kind !== "run-lifecycle" || lifecycleAudit.result.kind !== "run"
      || lifecycleAudit.result.runId !== retry.replacementRunId || canonicalJsonStringify(lifecycleAudit.request) !== canonicalJsonStringify(lifecycle)
      || next === undefined || next.envelope.runId === child.envelope.runId || history.includes(next.envelope.runId)
      || next.envelope.attempt !== retry.replacementAttempt || lifecycleRequest.appVersion !== next.appVersion
      || lifecycleRequest.runtimeConfig.configFingerprint !== next.envelope.configFingerprint) throw new Error("delegation-retry-binding-mismatch");
    if ((retry.scope === undefined) !== (next.envelope.continuation !== undefined)) throw new Error("delegation-retry-scope-continuation-mismatch");
    assertDelegationReplacement(repositories, original, child, next);
    child = next; history.push(next.envelope.runId);
  }
}

export function authenticateContinuationRetryOwner(repositories: AuthorityRepositories,
  run: RunRecord, owner: NonNullable<z.infer<typeof DelegationRetryRequestSchema>["continuationOwner"]>, sourceCommandId: string, visited = new Set<string>()) {
  if (visited.size >= 16 || visited.has(owner.runId)) throw new Error("delegation-continuation-owner-cycle-or-depth");
  visited.add(owner.runId);
  const current = repositories.runs.get(owner.runId);
  if (current === undefined || current.version < owner.version || current.envelope.attempt !== owner.attempt
    || current.envelope.workflow !== repositories.runs.get(run.envelope.parent?.runId ?? "")?.envelope.workflow
    || !validateRunContinuation(repositories, current.envelope).some(source => source.envelope.runId === run.envelope.parent?.runId)) {
    throw new Error("delegation-continuation-owner-unavailable");
  }
  const issue = repositories.lifecycleJournal.findContinuationIssue(owner.runId, owner.version);
  const source = repositories.commands.get(sourceCommandId);
  if (issue?.result.kind !== "run" || issue.result.appliedVersion !== owner.version || source === undefined) throw new Error("delegation-continuation-source-unavailable");
  if (issue.request.operation === "retry" || issue.request.operation === "recover") {
    const retry = (issue.request.operation === "recover" ? CanonicalRecoverRunRequestSchema : CanonicalRetrySourceRequestSchema).parse(issue.request.request);
    if (retry.continuationOwner !== undefined) {
      const previous = repositories.runs.get(retry.runId);
      if (previous === undefined || retry.sourceCommandId !== sourceCommandId) throw new Error("delegation-continuation-source-unavailable");
      authenticateContinuationRetryOwner(repositories, previous, retry.continuationOwner, sourceCommandId, visited);
    } else if (retry.sourceCommandId !== sourceCommandId || source.family !== "run" || source.type !== (issue.request.operation === "recover" ? "recover-run" : "retry")
      || source.target.runId !== retry.runId || source.target.expectedVersion !== retry.expectedVersion
      || current.envelope.retryOf !== retry.runId) throw new Error("delegation-continuation-source-mismatch");
  } else if (issue.request.operation === "create") {
    const create = CanonicalCreateRunRequestSchema.parse(issue.request.request);
    if (source.family !== "start" || source.type !== "start-run" || current.envelope.sourceBound?.confirmationCommandId !== sourceCommandId
      || create.commandId !== lifecycleCommandId("operator-create", { commandId: sourceCommandId, entry: 0 })
      || canonicalJsonStringify(create.continuation) !== canonicalJsonStringify(issue.result.continuation)) throw new Error("delegation-continuation-source-mismatch");
  } else throw new Error("delegation-continuation-source-unavailable");
  authenticateOperatorSource(repositories, source);
  return { current, source };
}

function provesReplacementStart(repositories: AuthorityRepositories, next: RunRecord): boolean {
  if (next.envelope.startAt === undefined || provesWriteAnswer(repositories, next)) return true;
  if (repositories.gateResults.listByRun(next.envelope.runId).length === 0) return false;
  authenticateRunGateResume(repositories, next, LOCAL_OPERATOR_ACTOR_ID);
  return true;
}

export function assertDelegationReplacement(repositories: AuthorityRepositories, original: RunRecord, previous: RunRecord, next: RunRecord): void {
  if (next.envelope.continuation !== undefined) validateRunContinuation(repositories, next.envelope);
  const origin = repositories.lifecycleJournal.findRunOrigin(next.envelope.runId);
  const issuance = origin === undefined ? undefined : repositories.lifecycleJournal.findAuditByCommand(origin.commandId);
  if (issuance === undefined || !("kind" in issuance) || issuance.kind !== "run-lifecycle" || issuance.result.kind !== "run"
    || canonicalJsonStringify(issuance.result.continuation ?? null) !== canonicalJsonStringify(next.envelope.continuation === undefined ? null : captureRunContinuation(repositories, previous))) {
    throw new Error("delegation-retry-continuation-binding-mismatch");
  }
  authenticateRunPriority(repositories, next, previous.envelope.priority, LOCAL_OPERATOR_ACTOR_ID);
  const fields = ["browserMode", "captureBrowserScreenshots", "stepOmissions"] as const;
  if (fields.some(field => canonicalJsonStringify(next.envelope[field] ?? null) !== canonicalJsonStringify(original.envelope[field] ?? null))
    || next.sessionId !== previous.sessionId || next.envelope.recovery !== undefined || next.envelope.sourceBound !== undefined
    || !provesReplacementStart(repositories, next) || next.envelope.injected !== undefined || next.envelope.freshnessOverride !== undefined) throw new Error("delegation-retry-options-mismatch");
  if (next.envelope.runId === previous.envelope.runId || next.envelope.retryOf !== previous.envelope.runId
    || next.envelope.attempt <= previous.envelope.attempt || next.envelope.workflow !== original.envelope.workflow
    || next.envelope.shape !== original.envelope.shape
    || next.envelope.itemId !== original.envelope.itemId || next.envelope.contractFingerprint !== original.envelope.contractFingerprint
    || next.envelope.descriptorVersion !== original.envelope.descriptorVersion || next.envelope.dryRun !== original.envelope.dryRun
    || next.envelope.configFingerprint !== original.envelope.configFingerprint || next.envelope.configSnapshotId !== original.envelope.configSnapshotId
    || canonicalJsonStringify(next.envelope.parent) !== canonicalJsonStringify(original.envelope.parent)
    || delegationChildInputFingerprint(next.input.parsed.value) !== delegationChildInputFingerprint(original.input.parsed.value)
    || canonicalJsonStringify(next.envelope.requestedInstance ?? {}) !== canonicalJsonStringify(original.envelope.requestedInstance ?? {})
    || canonicalJsonStringify(next.envelope.resolvedInstance) !== canonicalJsonStringify(original.envelope.resolvedInstance)
    || canonicalJsonStringify(valueFreeProtectedData(next.input, retainedRunProtectedBindings(next))) !== canonicalJsonStringify(valueFreeProtectedData(original.input, retainedRunProtectedBindings(original)))) throw new Error("delegation-retry-binding-mismatch");
}
