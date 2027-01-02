import { FilingAttemptLinkSchema, type QueueRecordMember } from "../../../models/dashboard/projection.js";
import { readRunPreviewResult } from "../../../models/run/result.js";
import { searchPartitionDay } from "../../../models/dashboard/search-calendar.js";
import type { RunDetailWire } from "../../../models/dashboard/run-detail.js";
import { runClaim, type RunRecord } from "../../../models/run/record.js";
import { OnbaseSavedDocumentSchema } from "../../../models/systems/onbase/import-document.js";
import { OnbaseCommitImport } from "../../../models/systems/onbase/upload-import.js";
import { TransactionOutcomeSchema } from "../../../rules/write-safety/write-safety.js";
import { deriveRunStatus, panelKindOf } from "../../../rules/runs/run-status.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { hasUnreadableEnding } from "../../storage/sqlite/write-answer-authority.js";
import { childTerminalSettlement } from "../../storage/sqlite/delegation-retry-lineage.js";
import { finishedEmergencyContactFilingAncestors } from "../../storage/sqlite/emergency-contact-filing-retry.js";
import { RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import { ocrChildRetryAvailable } from "../lifecycle/ocr-review-authority.js";
import { earlierSaveBlocksRetry, memberEarlierSave } from "./run-detail/failure-retry.js";
import { aggregateMemberRetryAvailable } from "./run-retry.js";
import type { RunDetailQueryDeps } from "./run-detail-types.js";
import { cancelledUnresolvedSave } from "./cancelled-save-fact.js";

type Repositories = AuthorityRepositories;
type Group = ReturnType<Repositories["dependencies"]["groups"]>[number]["group"];
type MemberFiling = NonNullable<Extract<QueueRecordMember, { kind: "record" }>["filing"]>;

function filingSlot(repositories: Repositories, member: RunRecord) {
  if (member.envelope.parent?.edgeId !== "approved-records") return undefined;
  const groups = repositories.dependencies.groups(member.envelope.runId).filter(({ manifest, group }) =>
    group.invocation.nodeId === "onbase-filing" && manifest.edgeId === "onbase-filing");
  const children = groups[0]?.group.children ?? [];
  if (groups.length > 1 || children.length > 1) throw new RunContinuationRefusedError("emergency-contact-filing-slot-ambiguous");
  const slot = children[0];
  if (slot === undefined) return undefined;
  const owners = new Set([member.envelope.runId, ...member.envelope.continuation?.sources.map(({ runId }) => runId) ?? []]);
  const owner = finishedEmergencyContactFilingAncestors(repositories, slot.child)?.member.envelope.runId;
  if (owner === undefined || !owners.has(owner)) throw new RunContinuationRefusedError("emergency-contact-filing-slot-owner-mismatch");
  return slot;
}

function attemptLink(run: RunRecord, status = deriveRunStatus(run)) {
  const { runId, workflow, shape, enqueuedAt, attempt } = run.envelope;
  return FilingAttemptLinkSchema.parse({ runId, workflowId: workflow, label: "OnBase Emergency Contact",
    panelKind: panelKindOf(shape, false), status, partitionDay: searchPartitionDay(new Date(enqueuedAt)),
    section: "logs", attempt, version: run.version });
}

function filedDespiteStop(repositories: Repositories, run: RunRecord): boolean {
  return repositories.writeIntents.listByRun(run.envelope.runId).some(intent => {
    if (intent.taskId !== OnbaseCommitImport.id) return false;
    const proof = intent.status === "committed" && intent.runAttempt === run.envelope.attempt ? intent.completionProof
      : intent.status === "observed-present" ? intent.observedProof : undefined;
    if (proof === undefined) return false;
    OnbaseSavedDocumentSchema.parse(proof.value);
    return true;
  });
}

function completedFilingState(repositories: Repositories, { child, terminal }: Group["children"][number]): MemberFiling["state"] | undefined {
  const result = terminal ?? childTerminalSettlement(child, repositories);
  if (result?.state !== "satisfied") throw new Error("emergency-contact-filing-result-unavailable");
  if (result.kind === "preview") return "previewed";
  return child.envelope.stepOmissions?.some(({ step }) => step === "import-document") ? undefined : "filed";
}

function filingState(repositories: Repositories, slot: Group["children"][number]): MemberFiling["state"] | undefined {
  const { child, history } = slot;
  switch (child.lifecycle.state) {
    case "parked-gate": return "review";
    case "parked-write": return "verification";
    case "queued":
      if (hasUnreadableEnding(repositories, child)) return "damaged";
      return history.length > 1 ? "retry-queued" : "queued";
    case "terminal":
      if (child.lifecycle.outcome === "done") return completedFilingState(repositories, slot);
      if (filedDespiteStop(repositories, child)) return "filed-after-stop";
      if (child.lifecycle.outcome === "failed" || child.lifecycle.outcome === "interrupted") return "failed";
      return cancelledUnresolvedSave(repositories, child) ? "verification" : "cancelled";
    default: return history.length > 1 ? "retrying" : "filing";
  }
}

function previewSaveLabel(repositories: Repositories, { envelope, lifecycle }: RunRecord): MemberFiling["saveLabel"] {
  if (lifecycle.state !== "terminal" || lifecycle.outcome !== "done") return undefined;
  const result = repositories.runResults.get(envelope.runId);
  if (result === undefined || result.attempt !== envelope.attempt) return undefined;
  const step = readRunPreviewResult(result)?.steps.find(({ nodeId }) => nodeId === "contact-preview");
  if (step?.state !== "transaction-preview") return undefined;
  return step.preview.outcome.state === "already-present" ? "Already present" : "Save previewed";
}

function saveLabel(repositories: Repositories, member: RunRecord): MemberFiling["saveLabel"] {
  const { envelope } = member;
  if (envelope.dryRun) return previewSaveLabel(repositories, member);
  const checkpoint = repositories.runCheckpoints.listByAttempt(envelope.workflow, envelope.itemId, "contact-preview", envelope.attempt)
    .filter(entry => entry.runId === envelope.runId).at(-1);
  if (checkpoint === undefined || checkpoint.assertion !== undefined) return undefined;
  return TransactionOutcomeSchema.parse(checkpoint.output.value).disposition === "committed" ? "Saved" : "Already present";
}

function presentFiling(repositories: Repositories, slot: Group["children"][number], save: () => MemberFiling["saveLabel"]) {
  const state = filingState(repositories, slot);
  if (state === undefined) return undefined;
  const current = attemptLink(slot.child, state === "damaged" ? "blocked" : undefined);
  return { history: slot.history, legacy: slot.dependency.policy.onChildFailed === "block-parent", filing: { state, saveLabel: save(), current } };
}

export function readMemberFiling(repositories: Repositories, member: RunRecord) {
  const slot = filingSlot(repositories, member);
  return slot === undefined ? undefined : presentFiling(repositories, slot, () => saveLabel(repositories, member));
}

export function readStandaloneFiling(repositories: Repositories, member: Group["children"][number]) {
  return presentFiling(repositories, member, () => undefined);
}

function readFilingAttempts(repositories: Repositories, run: RunRecord): RunDetailWire["filingAttempts"] {
  const ancestors = finishedEmergencyContactFilingAncestors(repositories, run);
  if (ancestors === undefined) return undefined;
  const slot = filingSlot(repositories, ancestors.member);
  if (slot === undefined || !slot.history.includes(run.envelope.runId)) return undefined;
  const attempts = slot.history.map(id => {
    const attempt = id === run.envelope.runId ? run : repositories.runs.get(id);
    if (attempt === undefined) throw new Error("emergency-contact-filing-attempt-unavailable");
    const { runId, partitionDay, version, attempt: number } = attemptLink(attempt);
    return { runId, partitionDay, version, attempt: number };
  });
  const current = slot.child, status = deriveRunStatus(current);
  const stopAllowed = slot.attempt === "retry" && current.envelope.continuation === undefined
    ? (status === "queued" || status === "running") && repositories.writeIntents.listByRun(current.envelope.runId).every(intent =>
        intent.status !== "parked" && (intent.status !== "attempting" || runClaim(current) !== undefined))
    : undefined;
  return { attempts, currentRunId: current.envelope.runId, stopAllowed };
}

export function childRunControls(canonical: RunDetailQueryDeps["canonical"], run: RunRecord) {
  if (canonical === undefined || run.envelope.parent === undefined) return { filingAttempts: undefined, retryAvailable: false };
  return canonical.database.withAuthorityReadSnapshot(() => {
    const repositories = canonical.database.authority, resolve = (id: string) => canonical.descriptors.resolve(id);
    const filingAttempts = readFilingAttempts(repositories, run);
    const retryAvailable = ocrChildRetryAvailable(repositories, canonical.reader, run, resolve)
      || aggregateMemberRetryAvailable(repositories, canonical.reader, run, resolve);
    return { filingAttempts, retryAvailable: retryAvailable && !earlierSaveBlocksRetry(memberEarlierSave(canonical, run)) };
  });
}
