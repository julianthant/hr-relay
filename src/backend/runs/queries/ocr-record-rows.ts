import type { DelegatedRecordBinding } from "../../../models/workflow/delegated-record.js";
import { OcrPageWorkflowInputSchema } from "../../../models/workflows/ocr-page/input.js";
import { ReadOcrSourcePages } from "../../../models/workflows/ocr/read-source-pages.js";
import type { QueueMemberTarget, QueueRecordMembers } from "../../../models/dashboard/projection.js";
import { initialOcrReviewRecords, ocrRecordName } from "../../../models/ocr/review.js";
import { ocrRecordSourcePages } from "../../../models/ocr/review-record.js";
import type { RunRecord } from "../../../models/run/record.js";
import { titleCasePersonName } from "../../../models/fields/cell-coercion.js";
import { deriveRunStatus, panelKindOf, type RunQueueStatus } from "../../../rules/runs/run-status.js";
import { directIdentifierDisplay } from "../../../rules/redaction/redaction.js";
import { LocalDateSchema } from "../../../rules/identity/ids.js";
import { searchPartitionDay } from "../../../models/dashboard/search-calendar.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import type { readOcrReviewAuthority } from "../lifecycle/ocr-review-authority.js";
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
  return (pages?.children ?? []).filter(member => runStatus(repositories, member.child) === "failed").map(member => {
    const input = OcrPageWorkflowInputSchema.parse(member.child.input.parsed.value);
    return { kind: "page-failure" as const, ownerRunId: owner.envelope.runId, sourcePage: input.page.sourcePage,
      title: `Page ${input.page.sourcePage}`, status: "failed" as const, statusLabel: "Failed", childRunIds: member.history,
      target: { ...link(member.child), section: "logs" as const } };
  });
}

type RowContext = {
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

export function recordRows(context: RowContext, completed: Parameters<typeof initialOcrReviewRecords>[0]["identities"]) {
  const { source, review, lookupChildren, statusOf, applyLookupVisibility } = context;
  const initial = new Map(initialOcrReviewRecords({ review: source.seed, identities: completed }).map(record => [record.recordId, record]));
  const requested = new Set(source.seed.records.filter(record => record.lookup.state === "required").map(record => record.recordId));
  const records = review === undefined ? source.seed.records : review.revision.records.map(record => ({ recordId: record.recordId,
    sourcePage: ocrRecordSourcePages(source.seed.records, record)[0], assertedEid: record.assertedEid }));
  return records.flatMap(record => {
    const bindings = source.bindings.filter(binding => binding.record.recordId === record.recordId);
    const children = bindings.map(binding => {
      const member = lookupChildren.get(binding.currentChildRunId);
      if (member === undefined) throw new OcrReviewRefusedError();
      return { ...member, status: statusOf(member.child) };
    });
    if (applyLookupVisibility && children.length > 0 && children.every(member => member.visibility === "linked"
      || member.visibility === "hidden-unless-failed" && member.status !== "failed")) return [];
    return presentRecord(context, { initial, requested, record, children, bindings });
  });
}

type LookupChild = { child: RunRecord; status: RunQueueStatus };
function recordChild(children: LookupChild[]) {
  const selectedChild = children.find(member => isStoppedMember(member.status))
    ?? children.find(member => member.status !== "done") ?? children[0];
  const child = selectedChild?.child, childStatus = selectedChild?.status;
  return { child, childStatus };
}

function lookupStatus(current: CurrentRecord, childStatus: RunQueueStatus | undefined, awaitingLookup: boolean) {
  return recordStatus(current, childStatus, childStatus !== undefined && childStatus !== "done" || awaitingLookup);
}

function presentRecord(context: RowContext, { initial, requested, record, children, bindings }: {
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
  const title = recordTitle(current, eid, record.sourcePage);
  const looked = lookupStatus(current, childStatus, children.length === 0 && requested.has(record.recordId) && review === undefined);
  const status = looked.status;
  const statusLabel = child !== undefined && cancelledUnresolvedSave(context.repositories, child) ? "Save unclear" : looked.statusLabel;
  const target: QueueMemberTarget = review !== undefined && (!isStoppedMember(status) || status === "cancelled")
    ? { ...link(owner), panelKind: "review", section: "review", record: ref }
    : { ...link(child ?? owner), section: "logs" };
  return [{ kind: "record" as const, record: ref, title, status, statusLabel, childRunIds, target }];
}
