import { ONBASE_FILING_WORKFLOW_ID } from "../../../models/workflows/onbase/input.js";
import { authenticateDelegationGroup, newDelegationAuthenticationMemo } from "../../storage/sqlite/delegation-authority.js";
import { approvedOnbasePage } from "../../../models/workflows/onbase-import/approved-page.js";
import { ONBASE_IMPORT_HOSTS, OnbaseImportInputSchema } from "../../../models/workflows/onbase-import/input.js";
import { savePreviewOf } from "./run-logs-dry-run.js";
import { OcrApprovalReferenceSchema } from "../../../models/workflows/ocr/result.js";
import { QueueRecordMembersSchema, UNAVAILABLE_WORKFLOW_LABEL, type QueueRecordMembers } from "../../../models/dashboard/projection.js";
import { ocrSnapshotDigest } from "../../../models/ocr/review.js";
import type { RunRecord } from "../../../models/run/record.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { readOcrReviewAuthority, readOcrSnapshotsAuthority } from "../lifecycle/ocr-review-authority.js";
import { OcrReviewRefusedError } from "../../processing/ocr/review-authority.js";
import type { RunRecordService } from "../lifecycle/run-record-service.js";
import { descriptorRuntimeNodes, workflowDryRunSupport, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { readMemberFiling } from "./emergency-contact-filing-presentation.js";
import { assertPublishedCheckpoint, retainedField, originalCheckpoint, type AuthenticatedGroup } from "./ocr-record-source.js";
import { runLink, runStatus, isStoppedMember, stoppedMemberLabels } from "./ocr-record-rows.js";
import { cancelledUnresolvedSave } from "./cancelled-save-fact.js";

type WorkflowResolver = (workflowId: string) => AnyWorkflowDescriptor | undefined;
const displayHosts = new WeakMap<ReturnType<typeof newDelegationAuthenticationMemo>, Map<string, AuthorityRepositories>>();

export function displayHostMembers(repositories: AuthorityRepositories, host: RunRecord | undefined): AuthorityRepositories {
  if (!host?.envelope.dryRun) return repositories;
  const hostId = host.envelope.runId;
  const snapshot = repositories.dependencies.snapshotMemo(repositories);
  if (snapshot === undefined) return hostDisplay(repositories, hostId);
  const hosts = displayHosts.get(snapshot) ?? new Map<string, AuthorityRepositories>();
  const cached = hosts.get(hostId);
  if (cached !== undefined) return cached;
  const display = hostDisplay(repositories, hostId);
  hosts.set(hostId, display);
  displayHosts.set(snapshot, hosts);
  return display;
}

function hostDisplay(repositories: AuthorityRepositories, hostId: string): AuthorityRepositories {
  const { dependencies } = repositories;
  const memo = newDelegationAuthenticationMemo(true);
  const authenticateGroup: typeof dependencies.authenticateGroup = manifest => manifest.parentRunId === hostId
    ? authenticateDelegationGroup(repositories, manifest, new Set(), memo) : dependencies.authenticateGroup(manifest);
  return { ...repositories, dependencies: { ...dependencies, authenticateGroup,
    groups: (id, selection) => dependencies.groups(id, selection, id === hostId ? memo : undefined) } };
}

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

function filingRecord(input: ReturnType<typeof OnbaseImportInputSchema.parse>, member: Member, ids: readonly string[] | undefined, source: ReturnType<typeof approvalSnapshot>) {
  if (ids?.length !== 1 || member.child.envelope.workflow !== ONBASE_FILING_WORKFLOW_ID) throw new OcrReviewRefusedError();
  const record = source.snapshot.records.find(entry => entry.recordId === ids[0]);
  if (record === undefined || input.readingId !== source.review.accounting.readingId) throw new OcrReviewRefusedError();
  const expected = approvedOnbasePage(input.document, record, source.review, source.snapshot.records);
  if (expected === undefined || canonicalJsonStringify(expected) !== canonicalJsonStringify(member.child.input.parsed.value)) throw new OcrReviewRefusedError();
  return record;
}

function approvalBindings({ repositories }: ApprovalContext, parent: RunRecord,
  source: ReturnType<typeof approvalSnapshot>, approval: unknown) {
  const { snapshot } = source;
  const direct = ONBASE_IMPORT_HOSTS.includes(parent.envelope.workflow)
    ? OnbaseImportInputSchema.parse(parent.input.parsed.value) : undefined;
  const groups = repositories.dependencies.groups(parent.envelope.runId)
    .filter(({ group }) => group.invocation.nodeId === "members" && group.invocation.edgeId === "approved-records");
  if (groups.length > 1) throw new OcrReviewRefusedError();
  const group = groups[0]?.group;
  const bound = new Map<string, NonNullable<typeof group>["children"][number]>();
  if (group !== undefined) {
    const bind = (index: number, member: AuthenticatedGroup["children"][number]) => {
      if (direct) {
        const record = filingRecord(direct, member, group.invocation.children[index]?.sourceRecordIds, source);
        if (bound.has(record.recordId)) throw new OcrReviewRefusedError();
        bound.set(record.recordId, member);
        return;
      }
      const input = member.child.input.parsed.value;
      const memberRecord = retainedField(input, "record");
      const recordId = retainedField(memberRecord, "recordId");
      const record = snapshot.records.find(record => record.recordId === recordId);
      if (record === undefined || canonicalJsonStringify(retainedField(input, "approval")) !== canonicalJsonStringify(approval)
        || canonicalJsonStringify(memberRecord) !== canonicalJsonStringify(record)
        || group.invocation.children[index]?.sourceRecordIds !== undefined
          && canonicalJsonStringify(group.invocation.children[index]?.sourceRecordIds) !== canonicalJsonStringify([record.recordId])
        || bound.has(record.recordId)) throw new OcrReviewRefusedError();
      bound.set(record.recordId, member);
    };
    const { checkpoint } = originalCheckpoint(repositories,group,"approved-records");
    assertPublishedCheckpoint(repositories, parent, "approved-records", checkpoint);
    if (canonicalJsonStringify(retainedField(checkpoint.output.value, "snapshot")) !== canonicalJsonStringify(snapshot)) throw new OcrReviewRefusedError();
    for (const [index, member] of group.children.entries()) bind(index, member);
    if (direct && bound.size !== snapshot.records.length) throw new OcrReviewRefusedError();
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
  const snapshot = approvalSnapshot(context, approval);
  const bindings = approvalBindings(context, parent, snapshot, approval);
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
      target: { ...runLink(repositories, waiting.status !== "interrupted"
        && waiting.run.envelope.runId === filing?.filing.current.runId ? member.child : waiting.run,
        id => resolve(id)?.label ?? UNAVAILABLE_WORKFLOW_LABEL, false), section: "logs" } };
  }
  const { child, descriptor, status, statusLabel } = memberPresentation(repositories, member, resolve);
  return { ...row, filing: filing?.filing, childRunIds, ...memberStatus(child, status, statusLabel),
    ...memberPreview(repositories, status === "done" ? descriptor : undefined, member.terminal),
    target: { ...runLink(repositories, child, () => descriptor?.label ?? UNAVAILABLE_WORKFLOW_LABEL, false), section: "logs" } };
}

function memberStatus(child: RunRecord, status: ReturnType<typeof runStatus>, statusLabel: string) {
  const held = child.envelope.workflow === ONBASE_FILING_WORKFLOW_ID && child.lifecycle.state === "parked-write";
  return { status: status === "done" || isStoppedMember(status) || held ? status : "running", statusLabel: held ? "Needs review" : statusLabel };
}

function memberPreview(repositories: AuthorityRepositories, descriptor: ReturnType<WorkflowResolver>, terminal: Member["terminal"]) {
  if (terminal === undefined && descriptor?.presentation?.savePreview) return { previewState: "unavailable" };
  if (terminal?.state !== "satisfied" || terminal.kind !== "preview") return {};
  const save = savePreviewOf(repositories, descriptor, terminal);
  if (save?.state === "skipped") return { previewState: save.state, statusLabel: "Skipped", skipReason: save.reason };
  if (save?.state === "unavailable") return { previewState: save.state, statusLabel: "Save preview unavailable" };
  return { previewState: "previewed" };
}

function memberPresentation(repositories: AuthorityRepositories, member: Member, resolve: WorkflowResolver) {
  const child = member.child, descriptor = resolve(child.envelope.workflow);
  const exactDescriptor = descriptor?.version === child.envelope.descriptorVersion
    && descriptor.contractFingerprint === child.envelope.contractFingerprint;
  const support = exactDescriptor ? workflowDryRunSupport(descriptor) : undefined;
  const status = runStatus(repositories, child);
  const terminal = member.terminal;
  if (status === "done" && terminal?.state !== "satisfied") {
    if (!child.envelope.dryRun || !descriptor?.presentation?.savePreview) throw new OcrReviewRefusedError();
    return { child, descriptor, status, statusLabel: "Save preview unavailable" };
  }
  const omittedWrite = terminal?.state === "satisfied" && terminal.kind === "ordinary" && exactDescriptor
    && omittedMemberWrite(child, descriptor, resolve);
  const statusLabel = () => {
    const readOnly = support?.state === "unsupported" && support.reason === "no-transaction-node";
    if (cancelledUnresolvedSave(repositories, child)) return "Save unclear";
    if (isStoppedMember(status)) return stoppedMemberLabels[status];
    if (terminal?.state === "satisfied") {
      if (terminal.kind === "preview") return "Previewed";
      if (omittedWrite) return "Done outside Relay";
      if (!exactDescriptor) return "Done";
      return readOnly ? "Verified" : "Saved";
    }
    if (!exactDescriptor) return "Running";
    if (readOnly) return "Looking up";
    return child.envelope.dryRun ? "Previewing" : "Saving";
  };
  return { child, descriptor, status, statusLabel: statusLabel() };
}
