import { approvedOnbasePage, standaloneFilingDocument } from "../../../models/workflows/onbase-import/approved-page.js";
import { OcrApprovalReferenceSchema } from "../../../models/workflows/ocr/result.js";
import { QueueRecordMembersSchema, UNAVAILABLE_WORKFLOW_LABEL, type QueueRecordMembers } from "../../../models/dashboard/projection.js";
import { ocrSnapshotDigest } from "../../../models/ocr/review.js";
import type { RunRecord } from "../../../models/run/record.js";
import { approvedOnbaseFilingNeedsReadBack } from "../../../rules/write-safety/parked-resolution.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { readOcrReviewAuthority, readOcrSnapshotsAuthority } from "../lifecycle/ocr-review-authority.js";
import { OcrReviewRefusedError } from "../../processing/ocr/review-authority.js";
import type { RunRecordService } from "../lifecycle/run-record-service.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { descriptorRuntimeNodes, workflowDryRunSupport, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { readMemberFiling } from "./emergency-contact-filing-presentation.js";
import { retainedField, originalCheckpoint, type AuthenticatedGroup } from "./ocr-record-source.js";
import { runLink, runStatus, isStoppedMember, stoppedMemberLabels } from "./ocr-record-rows.js";

type WorkflowResolver = (workflowId: string) => AnyWorkflowDescriptor | undefined;
function heldMemberChild(repositories: AuthorityRepositories, member: RunRecord) {
  if (member.lifecycle.state === "terminal") return undefined;
  for (const { group } of repositories.dependencies.groups(member.envelope.runId)) for (const child of group.children) {
    const status = runStatus(repositories, child.child);
    if (status === "failed" || status === "blocked" || status === "interrupted" || status === "awaiting-approval") return { run: child.child, status, history: child.history };
  }
  return undefined;
}

function omittedMemberWrite(member: RunRecord, descriptor: AnyWorkflowDescriptor, resolve: (workflowId: string) => AnyWorkflowDescriptor | undefined): boolean {
  const skipped = new Set(descriptor.stepOmissions.flatMap(spec => spec.off === "manual"
    && member.envelope.stepOmissions?.some(({ workflow, step }) => workflow === undefined && step === spec.step) === true
    ? spec.skips ?? [] : []));
  return skipped.size > 0 && descriptorRuntimeNodes(descriptor).some(node => {
    if (!skipped.has(node.id)) return false;
    if (node.kind === "transaction" || node.kind === "task" && node.dryRun === "stop-before-publish") return true;
    if (node.kind !== "child-run") return false;
    const target = resolve(node.target.id);
    if (target === undefined) throw new OcrReviewRefusedError();
    const support = workflowDryRunSupport(target);
    return support.state === "supported" || support.reason !== "no-transaction-node";
  });
}

type ApprovalContext = {
  repositories: AuthorityRepositories;
  reader: Pick<RunRecordService, "read">;
  resolve: WorkflowResolver;
  assertPublishedCheckpoint: (repositories: AuthorityRepositories, owner: RunRecord, nodeId: string, checkpoint: RunCheckpointRecord) => void;
};

function approvalSnapshot({ repositories, reader }: ApprovalContext, approval: unknown) {
  const reference = OcrApprovalReferenceSchema.parse(approval);
  const review = readOcrReviewAuthority(repositories,reader,reference.sourceRunId);
  if (review === undefined) throw new OcrReviewRefusedError();
  const snapshot = readOcrSnapshotsAuthority(repositories,review).find(snapshot => snapshot.snapshotId === reference.snapshotId);
  if (snapshot === undefined || snapshot.sourceRunId !== reference.sourceRunId || snapshot.revision !== reference.revision
    || ocrSnapshotDigest(snapshot) !== reference.digest) throw new OcrReviewRefusedError();
  return { snapshot, review: review.revision.seed.review };
}

function directFilingMatches(document: NonNullable<ReturnType<typeof standaloneFilingDocument>>, member: RunRecord,
  record: ReturnType<typeof approvalSnapshot>["snapshot"]["records"][number],
  { snapshot, review }: ReturnType<typeof approvalSnapshot>) {
  if (!approvedOnbaseFilingNeedsReadBack(member.envelope)) return false;
  const expected = approvedOnbasePage(document, record, review, snapshot.records);
  return expected !== undefined && canonicalJsonStringify(expected) === canonicalJsonStringify(member.input.parsed.value);
}

function approvalBindings({ repositories, assertPublishedCheckpoint }: ApprovalContext, parent: RunRecord,
  source: ReturnType<typeof approvalSnapshot>, approval: unknown) {
  const { snapshot } = source;
  const filingDocument = standaloneFilingDocument(parent);
  const groups = repositories.dependencies.groups(parent.envelope.runId)
    .filter(({ group }) => group.invocation.nodeId === "members" && group.invocation.edgeId === "approved-records");
  if (groups.length > 1) throw new OcrReviewRefusedError();
  const group = groups[0]?.group;
  const bound = new Map<string, NonNullable<typeof group>["children"][number]>();
  if (group !== undefined) {
    const bind = (index: number, member: AuthenticatedGroup["children"][number]) => {
      const input = member.child.input.parsed.value;
      const sourceIds = group.invocation.children[index]?.sourceRecordIds;
      const memberRecord = filingDocument === undefined ? retainedField(input, "record") : undefined;
      const recordId = filingDocument === undefined ? retainedField(memberRecord, "recordId") : sourceIds?.[0];
      const record = snapshot.records.find(record => record.recordId === recordId);
      if (record === undefined || bound.has(record.recordId)) throw new OcrReviewRefusedError();
      if (filingDocument !== undefined ? sourceIds?.length !== 1 || !directFilingMatches(filingDocument, member.child, record, source)
        : canonicalJsonStringify(retainedField(input, "approval")) !== canonicalJsonStringify(approval)
          || canonicalJsonStringify(memberRecord) !== canonicalJsonStringify(record)
          || sourceIds !== undefined && canonicalJsonStringify(sourceIds) !== canonicalJsonStringify([record.recordId])) throw new OcrReviewRefusedError();
      bound.set(record.recordId, member);
    };
    const { checkpoint } = originalCheckpoint(repositories,group,"approved-records");
    assertPublishedCheckpoint(repositories, parent, "approved-records", checkpoint);
    if (canonicalJsonStringify(retainedField(checkpoint.output.value, "snapshot")) !== canonicalJsonStringify(snapshot)) throw new OcrReviewRefusedError();
    for (const [index, member] of group.children.entries()) bind(index, member);
  }
  const selected = new Set(group === undefined ? snapshot.selectedRecordIds : bound.keys());
  const presentations = new Map([...bound].map(([recordId, member]) => [recordId, {
    held: heldMemberChild(repositories, member.child), filing: readMemberFiling(repositories, member.child),
  }]));
  return { group, bound, selected, presentations };
}

type Bindings = ReturnType<typeof approvalBindings>;
type RecordRow = Extract<QueueRecordMembers["members"][number], { kind: "record" }>;
type Member = AuthenticatedGroup["children"][number];

export function approvedParentMembers(context: ApprovalContext, parent: RunRecord, source: QueueRecordMembers, approval: unknown) {
  const { repositories } = context;
  const bindings = approvalBindings(context, parent, approvalSnapshot(context, approval), approval);
  const { group, bound, selected, presentations } = bindings;
  const runIds = [...new Set([...source.runIds, ...[...bound.values()].flatMap(member => member.history),
    ...[...presentations.values()].flatMap(({ held, filing }) => [...held?.history ?? [], ...filing?.history ?? []])])];
  return QueueRecordMembersSchema.parse({ runIds, members: source.members.filter(row => {
    const member = row.kind === "record" ? bound.get(row.record.recordId) : undefined;
    if (member === undefined || group === undefined) return true;
    const visibility = group.invocation.policy.visibility;
    return visibility === "inline" || visibility === "hidden-unless-failed"
      && runStatus(repositories, member.child) === "failed";
  }).map(row => {
    if (row.kind !== "record") return row;
    if (!selected.has(row.record.recordId)) return { ...row, status: "cancelled", statusLabel: "Not approved" };
    const member = bound.get(row.record.recordId);
    if (member === undefined) {
      const status = runStatus(repositories, parent);
      if (status === "done") return { ...row, status: "cancelled", statusLabel: "Skipped" };
      return { ...row, status: isStoppedMember(status) ? status : "running",
        statusLabel: isStoppedMember(status) ? stoppedMemberLabels[status] : parent.envelope.dryRun ? "Previewing" : "Saving" };
    }
    return approvedRow(context, row, member, presentations.get(row.record.recordId));
  }) });
}

function memberHistory(row: RecordRow, member: Member, presentation: ReturnType<Bindings["presentations"]["get"]>) {
  return [...new Set([...row.childRunIds, ...member.history, ...presentation?.held?.history ?? [], ...presentation?.filing?.history ?? []])];
}

function approvedRow({ repositories, resolve }: ApprovalContext, row: RecordRow, member: Member,
  presentation: ReturnType<Bindings["presentations"]["get"]>) {
  const { held: waiting, filing } = presentation ?? {};
  const childRunIds = memberHistory(row, member, presentation);
  const showHeld = (held: NonNullable<typeof waiting>) => held.status === "interrupted" || filing?.legacy === true
    || held.run.envelope.runId !== filing?.filing.current.runId;
  if (waiting !== undefined && showHeld(waiting)) {
    return { ...row, filing: filing?.filing, childRunIds, status: waiting.status,
      statusLabel: isStoppedMember(waiting.status) ? stoppedMemberLabels[waiting.status] : "Needs review",
      target: { ...runLink(repositories, waiting.status !== "interrupted" && waiting.run.envelope.runId === filing?.filing.current.runId ? member.child : waiting.run, id => resolve(id)?.label ?? UNAVAILABLE_WORKFLOW_LABEL, false), section: "logs" } };
  }
  const { child, descriptor, status, statusLabel } = memberPresentation(repositories, member, resolve);
  const filingHeld = child.lifecycle.state === "parked-write" && approvedOnbaseFilingNeedsReadBack(child.envelope);
  return { ...row, filing: filing?.filing, childRunIds, status: status === "done" || isStoppedMember(status) || filingHeld ? status : "running",
    statusLabel: filingHeld ? "Needs review" : statusLabel,
    target: { ...runLink(repositories, child, () => descriptor?.label ?? UNAVAILABLE_WORKFLOW_LABEL, false), section: "logs" } };
}

function memberPresentation(repositories: AuthorityRepositories, member: Member, resolve: WorkflowResolver) {
  const child = member.child, descriptor = resolve(child.envelope.workflow);
  const exactDescriptor = descriptor?.version === child.envelope.descriptorVersion
    && descriptor.contractFingerprint === child.envelope.contractFingerprint;
  const support = exactDescriptor ? workflowDryRunSupport(descriptor) : undefined;
  const readOnly = support?.state === "unsupported" && support.reason === "no-transaction-node";
  const status = runStatus(repositories, child);
  const terminal = member.terminal;
  if (status === "done" && terminal?.state !== "satisfied") throw new OcrReviewRefusedError();
  const omittedWrite = terminal?.state === "satisfied" && terminal.kind === "ordinary" && exactDescriptor
    && omittedMemberWrite(child, descriptor, resolve);
  const statusLabel = () =>
    isStoppedMember(status) ? stoppedMemberLabels[status]
      : terminal?.state === "satisfied" ? terminal.kind === "preview" ? "Previewed" : omittedWrite ? "Done outside Relay"
        : !exactDescriptor ? "Done" : readOnly ? "Verified" : "Saved"
      : !exactDescriptor ? "Running" : readOnly ? "Looking up" : child.envelope.dryRun ? "Previewing" : "Saving";
  return { child, descriptor, status, statusLabel: statusLabel() };
}
