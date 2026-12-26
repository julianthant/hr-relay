import type { DelegatedRecordBinding } from "../../../models/workflow/delegated-record.js";
import { ReadI9CheckRequests } from "../../../models/workflows/i9-check-start/read-requests.js";
import { ReadRetentionRow } from "../../../models/workflows/i9-check/read-retention-row.js";
import { OcrPageWorkflowInputSchema } from "../../../models/workflows/ocr-page/input.js";
import { ReadOcrSourcePages } from "../../../models/workflows/ocr/read-source-pages.js";
import type { QueueMemberTarget, QueueRecordMembers } from "../../../models/dashboard/projection.js";
import { ocrForm } from "../../../models/ocr/form-registry.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { initialOcrReviewRecords, ocrRecordName } from "../../../models/ocr/review.js";
import { ocrRecordSourcePages } from "../../../models/ocr/review-record.js";
import type { RunRecord } from "../../../models/run/record.js";
import { titleCasePersonName } from "../../../models/fields/cell-coercion.js";
import { deriveRunStatus, panelKindOf, type RunQueueStatus } from "../../../rules/runs/run-status.js";
import { directIdentifierDisplay } from "../../../rules/redaction/redaction.js";
import { LocalDateSchema } from "../../../rules/identity/ids.js";
import { searchPartitionDay } from "../../../models/dashboard/search-calendar.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { readOcrSnapshotsAuthority, type readOcrReviewAuthority } from "../lifecycle/ocr-review-authority.js";
import { OcrReviewRefusedError } from "../../processing/ocr/review-authority.js";
import { originalCheckpoint, type AuthenticatedGroup } from "./ocr-record-source.js";
import type { RecordSource } from "./ocr-record-members.js";
import { cancelledUnresolvedSave } from "./cancelled-save-fact.js";

export const stoppedMemberLabels = { failed: "Failed", blocked: "Blocked", cancelled: "Cancelled", interrupted: "Interrupted" } as const;

export function isStoppedMember(status: RunQueueStatus | undefined): status is keyof typeof stoppedMemberLabels {
  return status !== undefined && Object.hasOwn(stoppedMemberLabels, status);
}

export function readingMember(repositories: AuthorityRepositories, owner: RunRecord, pages: AuthenticatedGroup,
  { childRunIds, status, workflowLabel, reviewAvailable }: { childRunIds: readonly string[]; status: QueueRecordMembers["members"][number]["status"];
    workflowLabel: (workflowId: string) => string; reviewAvailable: boolean }) {
  const prepared = ReadOcrSourcePages.output.parse(originalCheckpoint(repositories,pages,"read-source-pages").checkpoint.output.value);
  return { kind: "reading" as const, ownerRunId: owner.envelope.runId,
    title: `${prepared.manifest.pageCount} ${prepared.manifest.pageCount === 1 ? "page" : "pages"}`,
    status, statusLabel: isStoppedMember(status) ? stoppedMemberLabels[status] : "Reading",
    childRunIds, target: { ...runLink(repositories, owner, workflowLabel, reviewAvailable), section: "logs" as const } };
}

export function runStatus(repositories: AuthorityRepositories, run: RunRecord) {
  return deriveRunStatus({ ...run, delegationWait: repositories.dependencies.waitState(run.envelope.runId) });
}

export function runLink(repositories: AuthorityRepositories, run: RunRecord, workflowLabel: (workflowId: string) => string, reviewAvailable: boolean) {
  return { runId: run.envelope.runId, workflowId: run.envelope.workflow,
    partitionDay: LocalDateSchema.parse(searchPartitionDay(new Date(run.envelope.enqueuedAt))), label: workflowLabel(run.envelope.workflow),
    status: runStatus(repositories, run), panelKind: panelKindOf(run.envelope.shape, reviewAvailable) };
}

export function pageFailureMembers(repositories: AuthorityRepositories, owner: RunRecord, pages: AuthenticatedGroup | undefined,
  link: (run: RunRecord) => Omit<Extract<QueueMemberTarget, { section: "logs" }>, "section">) {
  const failures = (pages?.children ?? []).filter(member => runStatus(repositories, member.child) === "failed");
  if (failures.length === 0) return [];
  const pdf = documentLabel(repositories, owner);
  return failures.map(member => {
    const input = OcrPageWorkflowInputSchema.parse(member.child.input.parsed.value);
    return { kind: "page-failure" as const, ownerRunId: owner.envelope.runId, sourcePage: input.page.sourcePage,
      title: [...pdf, `Page ${input.page.sourcePage}`].join(" · "), status: "failed" as const, statusLabel: "Failed", childRunIds: member.history,
      target: { ...link(member.child), section: "logs" as const } };
  });
}

type RowContext = {
  resolve: (workflowId: string) => AnyWorkflowDescriptor | undefined;
  repositories: AuthorityRepositories;
  owner: RunRecord;
  source: RecordSource;
  review: ReturnType<typeof readOcrReviewAuthority>;
  pages: AuthenticatedGroup | undefined;
  lookupChildren: ReadonlyMap<string, { child: RunRecord; visibility: string }>;
  link: (run: RunRecord) => ReturnType<typeof runLink>;
  statusOf: (run: RunRecord) => RunQueueStatus;
  applyLookupVisibility: boolean;
};
type CurrentRecord = ReturnType<typeof initialOcrReviewRecords>[number];

function pageHistory({ source, pages }: RowContext, current: CurrentRecord) {
  if ("manualEntry" in source.seed.accounting && current.provenance !== undefined) return [];
  const pageMembers = ocrRecordSourcePages(source.seed.records, current).map(number => {
    const index = source.seed.accounting.manifest.pages.findIndex(page => page.sourcePage === number);
    const page = source.seed.accounting.outcomes[index];
    if (page === undefined || current.provenance === undefined && page.state !== "done") throw new OcrReviewRefusedError();
    const member = pages?.children.find(member => member.history.includes(page.runId));
    if (member === undefined) throw new OcrReviewRefusedError();
    return member;
  });
  return pageMembers.flatMap(member => member.history);
}

function recordStatus(current: CurrentRecord, childStatus: RunQueueStatus | undefined, pending: boolean) {
  const status = current.discarded ? "cancelled" : isStoppedMember(childStatus) ? childStatus
    : pending ? "running" : current.assertedEid !== null && current.provenance === undefined ? "done" : "awaiting-approval";
  const statusLabel = current.discarded ? "Not approved" : isStoppedMember(status) ? stoppedMemberLabels[status]
    : status === "running" ? "Looking up" : status === "done" ? "Verified"
      : current.provenance !== undefined ? current.assertedEid === null ? "Needs review" : "Ready" : "Needs lookup";
  return { status, statusLabel } as const;
}

function recordTitle(current: CurrentRecord, eid: CurrentRecord["assertedEid"], sourcePage: number) {
  const name = ocrRecordName(current.fields);
  return [name === null ? null : titleCasePersonName(name), eid === null ? null : `EID ${directIdentifierDisplay(eid)}`]
    .filter(part => part !== null).join(" · ") || `Page ${sourcePage}`;
}

function documentLabel(repositories: AuthorityRepositories, owner: RunRecord) {
  const parent = owner.envelope.parent;
  if (parent?.edgeId !== "i9-documents") return [];
  const groups = repositories.dependencies.groups(parent.runId).filter(entry => entry.manifest.edgeId === parent.edgeId);
  const documents = groups[0]?.group.children;
  if (groups.length !== 1 || documents === undefined) throw new OcrReviewRefusedError();
  const index = documents.findIndex(member => member.history.includes(owner.envelope.runId));
  if (index < 0) throw new OcrReviewRefusedError();
  return documents.length > 1 ? [`PDF ${index + 1}`] : [];
}

function pageTitle({ seed, pdf }: { seed: RecordSource["seed"]; pdf: string[] }, current: CurrentRecord, eid: CurrentRecord["assertedEid"], sourcePage: number) {
  const base = recordTitle(current, eid, sourcePage);
  return seed.formType !== "i9" ? base : [
    ...(base === `Page ${sourcePage}` ? [] : [base]),
    ...pdf,
    ...i9Pages(seed, current, sourcePage).map(page => `Page ${page.sourcePage} · Section ${page.pageKind === "i9-section1" ? 1 : 2}`),
  ].join(" · ");
}

function i9Pages(seed: RecordSource["seed"], current: CurrentRecord, sourcePage: number) {
  if (current.provenance !== undefined) return current.provenance.pages;
  const outcome = seed.accounting.outcomes[sourcePage - 1];
  if (outcome?.state !== "done") throw new OcrReviewRefusedError();
  const { pageKind } = outcome.output.extraction;
  if (pageKind !== "i9-section1" && pageKind !== "i9-section2") throw new OcrReviewRefusedError();
  return [{ sourcePage, pageKind }];
}

function retentionTarget(group: AuthenticatedGroup, resolve: RowContext["resolve"]) {
  const descriptor = resolve(group.parent.envelope.workflow);
  if (descriptor === undefined) throw new OcrReviewRefusedError();
  const node = descriptorRuntimeNodes(descriptor).find(entry => entry.id === group.invocation.nodeId);
  if (node?.kind !== "child-run" || node.edgeId !== group.invocation.edgeId || node.target.id !== group.invocation.target.workflowId) throw new OcrReviewRefusedError();
  return node.target.id;
}

function retentionChecks({ owner, repositories, resolve }: RowContext, snapshotId: string) {
  const checks = new Map<string, AuthenticatedGroup["children"][number]>();
  const parent = owner.envelope.parent;
  if (parent === undefined) throw new OcrReviewRefusedError();
  const groups = repositories.dependencies.groups(parent.runId).filter(({ group }) => group.invocation.edgeId === "i9-people");
  if (groups.length > 1) throw new OcrReviewRefusedError();
  const group = groups[0]?.group;
  if (group === undefined) return checks;
  const workflow = retentionTarget(group, resolve);
  const { checkpoint } = originalCheckpoint(repositories, group, "read-requests");
  const { people } = ReadI9CheckRequests.output.parse(checkpoint.output.value);
  for (const [index, person] of people.entries()) {
    const member = group.children[index];
    if (member?.child.envelope.workflow !== workflow) throw new OcrReviewRefusedError();
    for (const source of person.sources) {
      if (source.ocrRunId !== owner.envelope.runId) continue;
      if (source.snapshotId !== snapshotId) throw new OcrReviewRefusedError();
      checks.set(source.recordId, member);
    }
  }
  return checks;
}

function i9Review(context: RowContext) {
  const { source, review, repositories, owner } = context;
  if (owner.envelope.parent?.edgeId !== "i9-documents" || review === undefined) return;
  const snapshots = readOcrSnapshotsAuthority(repositories, review).filter(snapshot => snapshot.reviewDigest === review.digest);
  if (snapshots.length > 1) throw new OcrReviewRefusedError();
  const snapshot = snapshots[0];
  const selected = new Set(snapshot?.selectedRecordIds);
  const sections = new Map<string, Set<string>>();
  for (const record of snapshot?.records ?? []) {
    if (record.assertedEid === null) throw new OcrReviewRefusedError();
    const kinds = sections.get(record.assertedEid) ?? new Set<string>();
    const [page] = ocrRecordSourcePages(source.seed.records, record);
    for (const entry of i9Pages(source.seed, record, page)) kinds.add(entry.pageKind);
    sections.set(record.assertedEid, kinds);
  }
  const checks = snapshot === undefined ? undefined : retentionChecks(context, snapshot.snapshotId);
  return { checks, selected, sections };
}

function i9Status(current: CurrentRecord, review: NonNullable<ReturnType<typeof i9Review>>) {
  if (current.assertedEid === null) return { status: current.discarded ? "cancelled" : "awaiting-approval", statusLabel: "Needs lookup" } as const;
  if (current.discarded || review.checks !== undefined && !review.selected.has(current.recordId)) return { status: "cancelled", statusLabel: "Not approved" } as const;
  const member = review.checks?.get(current.recordId);
  if (member === undefined) return { status: "awaiting-approval", statusLabel: "Ready" } as const;
  return retentionStatus(member, current.assertedEid, review.sections.get(current.assertedEid)?.size === 2);
}

function retentionStatus(member: AuthenticatedGroup["children"][number], eid: string, complete: boolean) {
  const status = deriveRunStatus(member.child);
  if (isStoppedMember(status)) return { status, statusLabel: stoppedMemberLabels[status] };
  if (status !== "done") return { status, statusLabel: "Looking up" } as const;
  const terminal = member.terminal;
  if (terminal?.state !== "satisfied" || terminal.kind !== "ordinary") return { status: "partial", statusLabel: "Needs review" } as const;
  const { identity, row } = ReadRetentionRow.output.parse(terminal.result.result.value);
  return identity.status === "found" && identity.eid === eid && row.ucpathEmplId === eid && complete
    ? { status: "done", statusLabel: "Done" } as const : { status: "partial", statusLabel: "Needs review" } as const;
}

export function recordRows(context: RowContext, completed: Parameters<typeof initialOcrReviewRecords>[0]["identities"]) {
  const { source, review, lookupChildren, statusOf, applyLookupVisibility } = context;
  const i9 = i9Review(context);
  const pdf = documentLabel(context.repositories, context.owner);
  const initial = new Map(initialOcrReviewRecords({ review: source.seed, identities: completed }).map(record => [record.recordId, record]));
  const requested = new Set(source.seed.records.filter(record => record.lookup.state === "required").map(record => record.recordId));
  const records = review === undefined ? source.seed.records : review.revision.records.map(record => ({ recordId: record.recordId,
    sourcePage: ocrRecordSourcePages(source.seed.records, record)[0], assertedEid: record.assertedEid }));
  const separate = new Set<string>();
  if (i9?.checks !== undefined) {
    const signerWorkflow = ocrForm("i9").lookup;
    for (const [id, { child }] of lookupChildren) {
      if (child.envelope.workflow === signerWorkflow && isStoppedMember(statusOf(child))) separate.add(id);
    }
  }
  const attached = source.bindings.filter(binding => !separate.has(binding.currentChildRunId));
  const members = records.flatMap(record => {
    const bindings = attached.filter(binding => binding.record.recordId === record.recordId);
    const children = bindings.map(binding => {
      const member = lookupChildren.get(binding.currentChildRunId);
      if (member === undefined) throw new OcrReviewRefusedError();
      return { ...member, status: statusOf(member.child) };
    });
    if (applyLookupVisibility && children.length > 0 && children.every(member => member.visibility === "linked"
      || member.visibility === "hidden-unless-failed" && member.status !== "failed")) return [];
    return presentRecord(context, { i9, pdf, initial, requested, record, children, bindings });
  });
  return { members, separate };
}

type LookupChild = { child: RunRecord; status: RunQueueStatus };
function recordChild(children: LookupChild[]) {
  const selectedChild = children.find(member => isStoppedMember(member.status))
    ?? children.find(member => member.status !== "done") ?? children[0];
  const child = selectedChild?.child, childStatus = selectedChild?.status;
  return { child, childStatus };
}

function lookupStatus(current: CurrentRecord, childStatus: RunQueueStatus | undefined, awaitingLookup: boolean, i9: ReturnType<typeof i9Review>) {
  const looked = recordStatus(current, childStatus, childStatus !== undefined && childStatus !== "done" || awaitingLookup);
  const shown = i9 === undefined || isStoppedMember(looked.status) && !current.discarded ? looked : i9Status(current, i9);
  return { ...shown, openReview: !isStoppedMember(looked.status) || looked.status === "cancelled" };
}

function presentRecord(context: RowContext, { i9, pdf, initial, requested, record, children, bindings }: {
  pdf: string[];
  i9: ReturnType<typeof i9Review>;
  initial: ReadonlyMap<string, CurrentRecord>; requested: ReadonlySet<string>;
  record: Pick<RecordSource["seed"]["records"][number], "recordId" | "assertedEid" | "sourcePage">;
  children: LookupChild[]; bindings: readonly DelegatedRecordBinding[];
}) {
  const { review, owner, link } = context;
  const { child, childStatus } = recordChild(children);
  const current = review === undefined ? initial.get(record.recordId) : review.revision.records.find(current => current.recordId === record.recordId);
  if (current === undefined) throw new OcrReviewRefusedError();
  const childRunIds = [...new Set([...pageHistory(context, current), ...bindings.flatMap(binding => binding.childRunIds)])];
  const ref = { runId: owner.envelope.runId, recordId: record.recordId };
  const eid = current.assertedEid ?? (review === undefined ? record.assertedEid : null);
  const title = pageTitle({ seed: context.source.seed, pdf }, current, eid, record.sourcePage);
  const shown = lookupStatus(current, childStatus, children.length === 0 && requested.has(record.recordId) && review === undefined, i9);
  const status = shown.status;
  const statusLabel = child !== undefined && cancelledUnresolvedSave(context.repositories, child) ? "Save unclear" : shown.statusLabel;
  const target: QueueMemberTarget = review !== undefined && shown.openReview
    ? { ...link(owner), panelKind: "review", section: "review", record: ref }
    : { ...link(child ?? owner), section: "logs" };
  return [{ kind: "record" as const, record: ref, title, status, statusLabel, childRunIds, target }];
}
