import { z } from "zod";
import { runClaim, type RunRecord } from "../../../models/run/record.js";
import { terminalEvidenceResult, type RunResultRecord } from "../../../models/run/result.js";
import { ocrReviewDigest, ocrSnapshotDigest } from "../../../models/ocr/review.js";
import { UcpathContactRefusedError } from "../../../models/systems/ucpath/emergency-contacts.js";
import { EmergencyContactMemberInputSchema } from "../../../models/workflows/emergency-contact-member/input.js";
import { OcrWorkflowResultSchema } from "../../../models/workflows/ocr/result.js";
import { OnbaseWorkflowCanonicalInputSchema } from "../../../models/workflows/onbase/input.js";
import { approvedEmergencyContact } from "../../../rules/ucpath/emergency-contact.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { systemClock } from "../../../rules/time/clock.js";
import type { CommandRequest } from "../../../rules/commands/commands.js";
import { createNoteTimelineWriter } from "../events/note-timeline-writer.js";
import { assertCanonicalRunCommandScope } from "./command-record-row.js";
import type { AuthorityRepositories } from "./authority-repositories.js";
import { DelegationRetryRequestSchema, DelegationSettlementRequestSchema, FinishedEmergencyContactFilingScopeSchema } from "./delegation-contracts.js";
import { authenticateRootRun } from "./delegation-root-authority.js";
import { RunContinuationRefusedError } from "./run-continuation.js";
import { proveRetainedContactSave, requireFilingUnwritten } from "./emergency-contact-filing-retry-writes.js";
import { CancellationSourceSchema } from "./run-store-contracts.js";
type Repositories = AuthorityRepositories;
type Scope = z.infer<typeof FinishedEmergencyContactFilingScopeSchema>;
type Selected = ReturnType<Repositories["dependencies"]["groups"]>[number];
type Filing = { manifest: Selected["manifest"]; invocation: Selected["group"]["invocation"]; history: readonly string[];
  dependencyId: string; settledDependencyVersion: number };
type Settlement = { run: RunRecord; result: RunResultRecord };
const ROOT_V2 = "ef7a01b80f1b8042edbf4cd1ef52775daf6ed91fc4e5b991d86ee51ec99b260c";
const MEMBER_V1 = "d114fc214b2dfa2717d164106f769fbafd3cfa1116b8c616ed05759e9962d7e8";
const MEMBER_V2 = "fb2b871aa3cfc741977ba5152dd663ebdb4a112521c16288b8744fad99ae6d42";
const ONBASE_V1 = "648edbe4f2381bf6ce8ee80c1b126d790035f4da5a2c233fe032eb233b2030bd";

function refuse(reason: string): never {
  throw new RunContinuationRefusedError(`finished-emergency-contact-filing-${reason}`);
}

const same = (left: unknown, right: unknown) => canonicalJsonStringify(left ?? null) === canonicalJsonStringify(right ?? null);
const live = (repositories: Repositories, run: RunRecord) =>
  repositories.deletedRuns.get(run.envelope.runId) === undefined && same(repositories.runs.get(run.envelope.runId), run);

export function finishedEmergencyContactFilingAncestors(repositories: Repositories, filing: RunRecord) {
  const link = filing.envelope.parent;
  if (filing.envelope.workflow !== "onbase" || link?.edgeId !== "onbase-filing") return;
  const member = repositories.runs.get(link.runId);
  if (member?.envelope.workflow !== "emergency-contact-member" || member.envelope.parent?.edgeId !== "approved-records") return;
  const root = repositories.runs.get(member.envelope.parent.runId);
  if (root?.envelope.workflow === "emergency-contact" && root.envelope.parent === undefined) return { member, root };
}

function selection(repositories: Repositories, parent: RunRecord, child: RunRecord, edgeId: string) {
  const matches = repositories.dependencies.groups(parent.envelope.runId, "retained")
    .filter(({ manifest }) => manifest.edgeId === edgeId)
    .flatMap(({ manifest, group }) => group.children.filter(member => member.history.includes(child.envelope.runId))
      .map(member => ({ manifest, invocation: group.invocation, member })));
  if (matches.length !== 1 || matches[0] === undefined) refuse("membership-unproved");
  return matches[0];
}

function proveEdge(filing: Filing, source: RunRecord, member: RunRecord, root: RunRecord) {
  const { invocation, manifest } = filing;
  const envelope = member.envelope;
  const target = source.envelope;
  const legacy = envelope.descriptorVersion === 1 && envelope.contractFingerprint === MEMBER_V1 && manifest.join === "all";
  const accounting = envelope.descriptorVersion === 2 && envelope.contractFingerprint === MEMBER_V2 && manifest.join === "all-settled";
  const policy = { onChildFailed: legacy ? "block-parent" : "allow-partial", cascadeCancel: "cascade",
    afterChildRetry: "resume-parent", visibility: "hidden-unless-failed" };
  if ((!legacy && !accounting) || !same([root.envelope.descriptorVersion, root.envelope.contractFingerprint], [2, ROOT_V2])
    || !same([target.descriptorVersion, target.contractFingerprint], [1, ONBASE_V1])
    || !same([invocation.nodeId, manifest.cardinality, manifest.children.length, manifest.edgeId], ["onbase-filing", "many", 1, "onbase-filing"])
    || manifest.revision !== undefined || !same([invocation.target.workflowId, invocation.target.contractFingerprint,
      invocation.target.descriptorVersion], ["onbase", ONBASE_V1, 1]) || !same(manifest.policy, policy)) refuse("definition-mismatch");
}

function nativeAudit(repositories: Repositories, id: string, operation: string, runId: string) {
  const command = repositories.lifecycleJournal.getCommand(id), audit = repositories.lifecycleJournal.findAuditByCommand(id);
  if (command === undefined || !("kind" in command) || command.kind !== "run-lifecycle" || command.operation !== operation
    || audit === undefined || !("kind" in audit) || audit.kind !== "run-lifecycle" || audit.result.kind !== "run"
    || audit.result.runId !== runId || !same(audit.request, command)) refuse("native-audit-unproved");
  return { command, appliedVersion: audit.result.appliedVersion };
}

function stopReference(repositories: AuthorityRepositories, run: RunRecord, allowedTargets: readonly RunRecord[]) {
  const runId = run.envelope.runId, native = repositories.lifecycleJournal.findCancellation(runId);
  const source = z.object({ runId: z.string(), expectedVersion: z.number(), cancellationSource: CancellationSourceSchema }).safeParse(native?.request);
  if (native === undefined || !source.success) refuse("stop-source-unproved");
  const { runId: requestedRunId, expectedVersion, cancellationSource: { rootRunId, commandId } } = source.data;
  const command = repositories.commands.get(commandId), audit = repositories.commandAudits.findByCommand(commandId);
  const { appliedVersion } = nativeAudit(repositories, native.commandId, native.operation, runId);
  if (!same([requestedRunId, native.commandId], [runId, lifecycleCommandId("operator-cancel", { commandId, runId })])
    || !allowedTargets.some(target => target.envelope.runId === rootRunId)
    || command?.family !== "run" || command.type !== "cancel"
    || !same([command.target.runId, command.requestedBy], [rootRunId, LOCAL_OPERATOR_ACTOR_ID])
    || audit?.result.state !== "applied" || !same(audit.request, command)
    || !audit.versionChanges.some(change => change.target.family === "run" && change.target.runId === runId && change.before === expectedVersion && change.after === appliedVersion)
    || !audit.versionChanges.some(change => change.target.family === "run" && change.target.runId === rootRunId
      && Number(change.before) === Number(command.target.expectedVersion) && change.after === command.target.expectedVersion + 1))
    throw new RunContinuationRefusedError("finished-emergency-contact-filing-stop-binding-mismatch");
  return commandId;
}

function settlement(repositories: Repositories, run: RunRecord) {
  const retained = repositories.runResults.getSettlement(run.envelope.runId, run.version);
  if (!live(repositories, run) || run.lifecycle.state !== "terminal" || runClaim(run) !== undefined
    || run.delegationRefresh?.phase === "waiting" || retained === undefined || !same(retained.run, run)
    || run.envelope.dryRun) refuse("settlement-unproved");
  return retained;
}

function anchor(repositories: Repositories, retained: Settlement, stopTargets: readonly RunRecord[]) {
  const { run, result } = retained;
  const stopped = run.lifecycle.state === "terminal" && run.lifecycle.outcome === "cancelled";
  return { runId: run.envelope.runId, version: run.version, resultDigest: result.resultDigest,
    ...(stopped ? { stopCommandId: stopReference(repositories, run, stopTargets) } : {}) };
}

function proveCitation(parent: Settlement, owner: Selected["group"]["invocation"], dependencyId: string, child: Settlement) {
  if (parent.run.lifecycle.state !== "terminal") refuse("ancestor-open");
  if (parent.run.lifecycle.outcome === "cancelled") return;
  const cited = parent.result.dependencies.find(entry => entry.state === "delegation-resolved" && entry.invocationCommandId === owner.commandId);
  if (parent.run.lifecycle.outcome !== "done" || parent.run.completion?.kind !== "done"
    || parent.run.completion.resultDigest !== parent.result.resultDigest || cited?.state !== "delegation-resolved"
    || !cited.members.some(entry => entry.dependencyId === dependencyId && entry.runId === child.run.envelope.runId
      && entry.attempt === child.run.envelope.attempt && entry.resultDigest === child.result.resultDigest
      && child.run.lifecycle.state === "terminal" && entry.lifecycle === child.run.lifecycle.outcome)) refuse("ancestor-citation-unproved");
}

function proveApprovalCommand(repositories: AuthorityRepositories, approval: z.infer<typeof EmergencyContactMemberInputSchema>["approval"]) {
  const gate = repositories.gateResults.get(`${approval.sourceRunId}:approve-records`);
  const command = repositories.commands.get(approval.snapshotId), audit = repositories.commandAudits.findByCommand(approval.snapshotId);
  if (command?.family !== "gate" || gate === undefined || !("commandId" in gate)
    || !same([command.target.runId, command.requestedBy, command.target.gateId, command.type, audit?.result.state ?? null, audit?.request ?? null,
      gate.commandId, gate.result.value], [approval.sourceRunId, LOCAL_OPERATOR_ACTOR_ID, "approve-records", "resolve-gate", "applied",
      command, approval.snapshotId, approval])) throw new RunContinuationRefusedError("finished-emergency-contact-filing-approval-command-mismatch");
}
function approvedFilingContact(record: z.output<typeof EmergencyContactMemberInputSchema>["record"]) {
  try {
    return approvedEmergencyContact(record);
  } catch (cause) {
    if (cause instanceof UcpathContactRefusedError) throw new RunContinuationRefusedError(cause.code, { cause });
    throw cause;
  }
}
function proveApprovedInput(repositories: Repositories, root: RunRecord, member: RunRecord, source: RunRecord) {
  const input = EmergencyContactMemberInputSchema.parse(member.input.parsed.value);
  const onbase = OnbaseWorkflowCanonicalInputSchema.parse(source.input.parsed.value);
  const { approval, record } = input, ocr = repositories.runs.get(approval.sourceRunId);
  if (ocr === undefined || !live(repositories, ocr) || ocr.envelope.workflow !== "ocr") refuse("ocr-source-unavailable");
  const { invocation, member: reading } = selection(repositories, root, ocr, "document-ocr");
  const snapshot = repositories.ocrReviews.snapshot(approval.snapshotId), revision = repositories.ocrReviews.latest(approval.sourceRunId);
  const result = OcrWorkflowResultSchema.parse(settlement(repositories, ocr).result.result.value);
  const contact = approvedFilingContact(record);
  if (snapshot === undefined || revision === undefined || !same([invocation.nodeId, reading.child.envelope.runId, result.approvedSnapshot],
    ["read-document", approval.sourceRunId, approval]) || !same([snapshot.sourceRunId, snapshot.revision, revision.revision,
      snapshot.reviewDigest, ocrSnapshotDigest(snapshot)], [approval.sourceRunId, approval.revision, approval.revision, ocrReviewDigest(revision), approval.digest]))
    refuse("approved-snapshot-mismatch");
  proveApprovalCommand(repositories, approval);
  if (!snapshot.selectedRecordIds.includes(record.recordId) || !same(snapshot.records.find(row => row.recordId === record.recordId), record)
    || input.onbaseFiling !== "file" || !same(onbase, { ucpathId: contact.emplId, referenceName: contact.expectedName,
      sourcePage: input.sourcePage, document: input.document }) || !same(repositories.ocrReviews.source(input.document.id)?.artifact, input.document))
    refuse("approved-input-mismatch");
  return { contact, recordId: record.recordId };
}
function failedFilingState(repositories: Repositories, { result, run }: Settlement, seenFailure: boolean) {
  const evidence = terminalEvidenceResult(result);
  const state = evidence?.kind === "failed-evidence" ? "failed" : evidence?.kind === "lifecycle-evidence" ? evidence.outcome : undefined;
  if (run.lifecycle.state !== "terminal" || run.lifecycle.outcome !== state) refuse("failure-outcome-mismatch");
  if (state === "failed") {
    const failure = run.lifecycle.failureId === undefined ? undefined : repositories.failures.get(run.lifecycle.failureId);
    if (failure?.writeState !== "not-attempted" && failure?.writeState !== "prepared") refuse("failure-write-outcome");
  } else if (state !== "cancelled" || !seenFailure) refuse("failure-history-unproved");
  return state;
}
function proveFailedHistory(repositories: Repositories, filing: Filing, ancestors: { member: RunRecord; root: RunRecord }) {
  let first: Settlement | undefined, source: Settlement | undefined;
  let expectedVersion = 1;
  const { dependencyId } = filing;
  for (const [index, runId] of filing.history.entries()) {
    const run = repositories.runs.get(runId) ?? refuse("filing-history-unavailable");
    source = settlement(repositories, run);
    const state = failedFilingState(repositories, source, first !== undefined);
    if (state === "failed") first ??= source;
    else stopReference(repositories, run, [ancestors.root, ancestors.member, run]);
    const { resultDigest } = source.result, childAttempt = run.envelope.attempt;
    const id = lifecycleCommandId("delegation-settlement", { dependencyId, childRunId: runId, childAttempt, resultDigest });
    const stored = DelegationSettlementRequestSchema.parse(nativeAudit(repositories, id, "delegation-settlement", runId).command.request);
    if (!same([stored.expectedVersion, stored.dependencyId, stored.resultDigest, stored.runId, stored.childAttempt, stored.state],
      [expectedVersion, dependencyId, resultDigest, runId, childAttempt, state])) refuse("filing-settlement-mismatch");
    const replacementRunId = filing.history[index + 1];
    const settledVersion = stored.expectedVersion + 1;
    if (replacementRunId === undefined && settledVersion !== filing.settledDependencyVersion) refuse("filing-settlement-mismatch");
    if (replacementRunId === undefined) break;
    const retryId = lifecycleCommandId("delegation-retry", { dependencyId, previousRunId: runId });
    const retry = DelegationRetryRequestSchema.parse(nativeAudit(repositories, retryId, "delegation-retry", replacementRunId).command.request);
    if (settledVersion !== retry.expectedVersion) refuse("filing-settlement-mismatch");
    expectedVersion = retry.expectedVersion + 1;
  }
  if (first === undefined || source === undefined) refuse("filing-history-unproved");
  return { first, source };
}
function proveScope(repositories: Repositories, run: RunRecord, filing: Filing): Scope {
  const ancestors = finishedEmergencyContactFilingAncestors(repositories, run);
  if (ancestors === undefined) refuse("ancestry-unproved");
  const { member, root } = ancestors;
  proveEdge(filing, run, member, root);
  authenticateRootRun(repositories, root);
  const rootSettlement = settlement(repositories, root), memberSettlement = settlement(repositories, member);
  const { manifest, invocation, member: slot } = selection(repositories, root, member, "approved-records");
  const planned = invocation.children[manifest.children.findIndex(entry => entry.dependencyId === slot.entry.dependencyId)];
  const input = proveApprovedInput(repositories, root, member, run);
  if (invocation.nodeId !== "members" || invocation.join !== "all-settled" || invocation.policy.cascadeCancel !== "cascade"
    || slot.child.envelope.runId !== member.envelope.runId || !slot.history.includes(member.envelope.runId)
    || planned?.childItemId !== slot.entry.childItemId
    || planned.sourceRecordIds !== undefined && !same(planned.sourceRecordIds, [input.recordId])) refuse("member-slot-mismatch");
  const history = proveFailedHistory(repositories, filing, ancestors);
  proveCitation(rootSettlement, invocation, slot.dependency.dependencyId, memberSettlement);
  proveCitation(memberSettlement, filing.invocation, filing.dependencyId, history.first);
  const config = repositories.configSnapshots.get(run.envelope.configSnapshotId);
  if (config?.fingerprint !== run.envelope.configFingerprint || repositories.runtimeConfig.get()?.configFingerprint !== config.fingerprint) refuse("runtime-mismatch");
  return FinishedEmergencyContactFilingScopeSchema.parse({
    kind: "finishedEmergencyContactFiling", root: anchor(repositories, rootSettlement, [root]),
    member: anchor(repositories, memberSettlement, [root, member]), originalFailure: anchor(repositories, history.first, []),
    source: anchor(repositories, history.source, [root, member, run]), save: proveRetainedContactSave(repositories, memberSettlement, input.contact),
  });
}

export function authorizeFinishedEmergencyContactFilingRetry(repositories: Repositories, run: RunRecord,
  admission?: { source: CommandRequest; continued?: unknown; replacementRunId?: string | undefined }): Scope {
  if (repositories.runs.admission().state !== "open") refuse("admission-closed");
  if (admission !== undefined) {
    if (admission.source.family !== "run" || admission.source.type !== "retry" || admission.continued !== undefined) refuse("operator-retry-required");
    assertCanonicalRunCommandScope(repositories, admission.source);
  }
  const ancestors = finishedEmergencyContactFilingAncestors(repositories, run);
  if (ancestors === undefined) refuse("ancestry-unproved");
  try {
    const { manifest, invocation, member } = selection(repositories, ancestors.member, run, "onbase-filing");
    if (member.child.envelope.runId !== run.envelope.runId || member.dependency.settlement !== undefined
      || !["failed", "cancelled"].includes(member.dependency.state)) refuse("slot-changed");
    const scope = proveScope(repositories, run, { manifest, invocation, history: member.history,
      dependencyId: member.dependency.dependencyId, settledDependencyVersion: member.dependency.version });
    requireFilingUnwritten(repositories, run, admission?.replacementRunId);
    return scope;
  } catch (cause) {
    if (cause instanceof RunContinuationRefusedError) throw cause;
    throw new RunContinuationRefusedError("finished-emergency-contact-filing-proof-unavailable", { cause });
  }
}
function appliedFilingRetryScope(repositories: AuthorityRepositories, candidate: RunRecord, previous: RunRecord, dependencyId: string) {
  const id = lifecycleCommandId("delegation-retry", { dependencyId, previousRunId: previous.envelope.runId });
  const audit = nativeAudit(repositories, id, "delegation-retry", candidate.envelope.runId);
  const retry = DelegationRetryRequestSchema.parse(audit.command.request);
  const source = repositories.commands.get(retry.sourceCommandId), sourceAudit = repositories.commandAudits.findByCommand(retry.sourceCommandId);
  if (retry.scope === undefined || retry.continuationOwner !== undefined || audit.appliedVersion !== 1
    || retry.parentVersion !== retry.scope.member.version
    || sourceAudit?.request.family !== "run" || sourceAudit.request.type !== "retry" || !same(sourceAudit.request, source)
    || sourceAudit.request.requestedBy !== LOCAL_OPERATOR_ACTOR_ID || sourceAudit.request.target.runId !== previous.envelope.runId
    || previous.version !== sourceAudit.request.target.expectedVersion || sourceAudit.result.state !== "applied"
    || !sourceAudit.result.affectedTargets.some(target => target.family === "run" && target.runId === candidate.envelope.runId))
    throw new RunContinuationRefusedError("finished-emergency-contact-filing-retry-scope-unproved");
  return { scope: retry.scope, settledDependencyVersion: retry.expectedVersion };
}

export function authenticateFinishedEmergencyContactFilingRetry(repositories: Repositories, candidate: RunRecord): Scope | undefined {
  if (candidate.envelope.retryOf === undefined || candidate.envelope.continuation !== undefined) return;
  const ancestors = finishedEmergencyContactFilingAncestors(repositories, candidate);
  if (ancestors === undefined) return;
  if (ancestors.member.lifecycle.state !== "terminal" || ancestors.root.lifecycle.state !== "terminal" || !live(repositories, candidate)) refuse("candidate-ancestry-unproved");
  const { manifest, invocation, member } = selection(repositories, ancestors.member, candidate, "onbase-filing");
  if (member.child.envelope.runId !== candidate.envelope.runId) refuse("slot-changed");
  const { dependencyId } = member.dependency, previous = repositories.runs.get(candidate.envelope.retryOf);
  if (previous === undefined) refuse("filing-history-unavailable");
  const { scope, settledDependencyVersion } = appliedFilingRetryScope(repositories, candidate, previous, dependencyId);
  const proved = proveScope(repositories, previous, { manifest, invocation, dependencyId, settledDependencyVersion, history: member.history.slice(0, -1) });
  if (!same(proved, scope)) refuse("retry-scope-drifted");
  return proved;
}

const reportedClaimRefusals = new WeakMap<Repositories, Map<string, string>>();
function logFilingClaimRefusal(repositories: Repositories, candidate: RunRecord, reason: string): void {
  const { runId, attempt, traceId, workflow } = candidate.envelope;
  const seen = reportedClaimRefusals.get(repositories) ?? new Map<string, string>();
  if (seen.get(runId) === reason) return;
  createNoteTimelineWriter({ repository: repositories.timelineEvents, clock: systemClock }).emitNote({
    workflow, address: { runId, attempt, traceId, spanPath: traceId }, level: "step", message: `Filing Retry refused: ${reason}`,
  });
  seen.set(runId, reason);
  const oldest = seen.keys().next();
  if (seen.size > 256 && !oldest.done) seen.delete(oldest.value);
  reportedClaimRefusals.set(repositories, seen);
}
export function finishedEmergencyContactFilingClaim(repositories: Repositories, candidate: RunRecord): "proved" | "refused" | undefined {
  try {
    return authenticateFinishedEmergencyContactFilingRetry(repositories, candidate) === undefined ? undefined : "proved";
  } catch (error) {
    if (!(error instanceof RunContinuationRefusedError)) throw error;
    if (candidate.lifecycle.state === "queued") logFilingClaimRefusal(repositories, candidate, error.message);
    return "refused";
  }
}
