import { FilingAttemptLinkSchema, type QueueRecordMember } from "../../../models/dashboard/projection.js";
import { searchPartitionDay } from "../../../models/dashboard/search-calendar.js";
import type { RunDetailWire } from "../../../models/dashboard/run-detail.js";
import { runClaim, type RunRecord } from "../../../models/run/record.js";
import { OnbaseSavedDocumentSchema } from "../../../models/systems/onbase/import-document.js";
import { OnbaseCommitImport } from "../../../models/systems/onbase/upload-import.js";
import { TransactionOutcomeSchema } from "../../../rules/write-safety/write-safety.js";
import { deriveRunStatus, panelKindOf } from "../../../rules/runs/run-status.js";
import { OnbaseResultSchema } from "../../../workflows/onbase/steps/import-document/step.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { childTerminalSettlement } from "../../storage/sqlite/delegation-authority.js";
import { finishedEmergencyContactFilingAncestors } from "../../storage/sqlite/emergency-contact-filing-retry.js";
import { ocrChildRetryAvailable } from "../lifecycle/ocr-review-authority.js";
import { aggregateMemberRetryAvailable } from "./run-retry.js";
import type { RunDetailQueryDeps } from "./run-detail-types.js";

type Repositories = AuthorityRepositories;
type Group = ReturnType<Repositories["dependencies"]["groups"]>[number]["group"];
type MemberFiling = NonNullable<Extract<QueueRecordMember, { kind: "record" }>["filing"]>;

function filingSlot(repositories: Repositories, member: RunRecord) {
  if (member.envelope.workflow !== "emergency-contact-member" || member.envelope.parent?.edgeId !== "approved-records") return undefined;
  const groups = repositories.dependencies.groups(member.envelope.runId).filter(({ manifest, group }) =>
    group.invocation.nodeId === "onbase-filing" && manifest.edgeId === "onbase-filing");
  const children = groups[0]?.group.children ?? [];
  if (groups.length > 1 || children.length > 1) throw new Error("emergency-contact-filing-slot-ambiguous");
  return children[0];
}

function attemptLink(run: RunRecord) {
  const { runId, workflow, shape, enqueuedAt, attempt } = run.envelope;
  return FilingAttemptLinkSchema.parse({ runId, workflowId: workflow, label: "OnBase Emergency Contact",
    panelKind: panelKindOf(shape, false), status: deriveRunStatus(run), partitionDay: searchPartitionDay(new Date(enqueuedAt)),
    section: "logs", attempt, version: run.version });
}

function filingImports(repositories: Repositories, run: RunRecord) {
  return repositories.writeIntents.listByRun(run.envelope.runId).filter(intent =>
    intent.taskId === OnbaseCommitImport.id && intent.runAttempt === run.envelope.attempt);
}

function filedDespiteStop(repositories: Repositories, run: RunRecord): boolean {
  return filingImports(repositories, run).some(intent => {
    const proof = intent.status === "committed" ? intent.completionProof : intent.status === "observed-present" ? intent.observedProof : undefined;
    if (proof === undefined) return false;
    OnbaseSavedDocumentSchema.parse(proof.value);
    return true;
  });
}

function filingState(repositories: Repositories, slot: Group["children"][number]): MemberFiling["state"] | undefined {
  const { child, terminal, history } = slot;
  switch (child.lifecycle.state) {
    case "parked-gate": return "review";
    case "parked-write": return "verification";
    case "queued": return history.length > 1 ? "retry-queued" : "queued";
    case "terminal":
      if (child.lifecycle.outcome === "failed" || child.lifecycle.outcome === "interrupted") return "failed";
      if (child.lifecycle.outcome !== "done") return filedDespiteStop(repositories, child) ? "filed-after-stop" : "cancelled";
      const result = terminal ?? childTerminalSettlement(child, repositories);
      if (result?.state !== "satisfied") throw new Error("emergency-contact-filing-result-unavailable");
      if (result.kind === "preview") return "previewed";
      const output = OnbaseResultSchema.parse(result.result.result.value);
      return output.disposition === "omitted" ? undefined : "filed";
    default: return history.length > 1 ? "retrying" : "filing";
  }
}

function saveLabel(repositories: Repositories, { envelope }: RunRecord): MemberFiling["saveLabel"] {
  if (envelope.dryRun) return "Save previewed";
  const checkpoint = repositories.runCheckpoints.listByAttempt(envelope.workflow, envelope.itemId, "contact-preview", envelope.attempt)
    .filter(entry => entry.runId === envelope.runId).at(-1);
  if (checkpoint === undefined || checkpoint.assertion !== undefined) return undefined;
  return TransactionOutcomeSchema.parse(checkpoint.output.value).disposition === "committed" ? "Saved" : "Already present";
}

export function readMemberFiling(repositories: Repositories, member: RunRecord) {
  const slot = filingSlot(repositories, member);
  if (slot === undefined) return undefined;
  const state = filingState(repositories, slot);
  if (state === undefined) return undefined;
  return { history: slot.history, legacy: slot.dependency.policy.onChildFailed === "block-parent", filing: { state, saveLabel: saveLabel(repositories, member), current: attemptLink(slot.child) } };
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
  const stopAllowed = current.envelope.retryOf !== undefined && (status === "queued" || status === "running")
    && repositories.writeIntents.listByRun(current.envelope.runId).every(intent =>
      intent.status !== "parked" && (intent.status !== "attempting" || runClaim(current) !== undefined));
  return { attempts, currentRunId: current.envelope.runId, stopAllowed };
}

export function childRunControls(canonical: RunDetailQueryDeps["canonical"], run: RunRecord): Pick<RunDetailWire, "filingAttempts" | "childRetry"> {
  if (canonical === undefined || run.envelope.parent === undefined) return {};
  return canonical.database.withAuthorityReadSnapshot(() => {
    const repositories = canonical.database.authority, resolve = (id: string) => canonical.descriptors.resolve(id);
    const filingAttempts = readFilingAttempts(repositories, run);
    const available = ocrChildRetryAvailable(repositories, canonical.reader, run, resolve)
      || aggregateMemberRetryAvailable(repositories, canonical.reader, run, resolve);
    return { filingAttempts, childRetry: available ? {
      key: "retry-child", label: "Retry", kind: "command", command: "retry", expectedVersion: run.version,
      intent: "neutral", icon: "retry", placement: ["banner"],
    } : undefined };
  });
}
