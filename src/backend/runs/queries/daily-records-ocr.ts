import { z } from "zod";
import type { DailyRecord } from "../../../models/dashboard/daily-records.js";
import type { QueueRecordMember } from "../../../models/dashboard/projection.js";
import { ocrRecordName, type OcrApprovedSnapshot } from "../../../models/ocr/review.js";
import type { OcrReviewRecord } from "../../../models/ocr/review-record.js";
import type { RunRecord } from "../../../models/run/record.js";
import { EmergencyContactMemberInputSchema } from "../../../models/workflows/emergency-contact-member/input.js";
import { OcrApprovalReferenceSchema } from "../../../models/workflows/ocr/result.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import { EidSchema } from "../../../rules/identity/ids.js";
import { deriveStableUuid } from "../../../rules/identity/identifiers.js";
import { readableWorkflowDescriptor } from "../../app/registries/workflow-descriptors.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { readOcrReviewAuthority, readOcrSnapshotsAuthority } from "../lifecycle/ocr-review-authority.js";
import { createTrustRunReader } from "../trust/canonical-reader.js";
import type { DailyRecordKey } from "./daily-records-evidence.js";
import { readQueueRecordMembers } from "./ocr-record-members.js";

const nameText = z.string().trim().min(1).max(160);

type OcrReviewContext = {
  readonly records: ReadonlyMap<string, OcrReviewRecord>;
  readonly selectedRecordIds: ReadonlySet<string> | undefined;
  readonly protectedSubject: boolean;
};

function isProtectedRun(run: RunRecord) {
  return retainedRunProtectedBindings(run).some(({ inputPath }) => inputPath !== "timekeeperName");
}

function representedRecords(children: readonly RunRecord[], owner: RunRecord) {
  return new Map(children.flatMap(child => {
    const { workflow, parent, runId } = child.envelope;
    if (workflow !== "emergency-contact-member" || parent?.runId !== owner.envelope.runId
      || parent.tracePrefix !== owner.envelope.traceId || parent.edgeId !== "approved-records") return [];
    const input = EmergencyContactMemberInputSchema.safeParse(child.input.parsed.value);
    return input.success ? [[runId, { runId: input.data.approval.sourceRunId, recordId: input.data.record.recordId }] as const] : [];
  }));
}

export function unresolvedOcrOutcome(
  member: QueueRecordMember,
  lifecycle: RunRecord["lifecycle"],
  rejected: boolean,
): DailyRecord["outcome"] {
  if (rejected) return "rejected";
  if (member.status === "cancelled" || member.status === "failed") return member.status;
  if (lifecycle.state === "terminal" && lifecycle.outcome === "cancelled") return "cancelled";
  if (lifecycle.state === "terminal" && lifecycle.outcome === "failed") return "failed";
  if (lifecycle.state === "terminal" || lifecycle.state === "parked-write"
    || member.status === "interrupted" || member.status === "blocked"
    || member.status === "done" && member.target.section !== "review") return "unknown";
  return "pending";
}

function approvedSelection(database: AuthorityDatabase, ocrRun: RunRecord, snapshots: readonly OcrApprovedSnapshot[]) {
  if (snapshots.length === 0) return undefined;
  const terminal = ocrRun.lifecycle.state === "terminal" ? database.authority.runResults.get(ocrRun.envelope.runId) : undefined;
  const value = terminal?.result.value;
  const reference = typeof value === "object" && value !== null
    ? OcrApprovalReferenceSchema.safeParse(Reflect.get(value, "approvedSnapshot")) : undefined;
  const matched = reference?.success ? snapshots.find(snapshot => snapshot.snapshotId === reference.data.snapshotId) : snapshots.at(-1);
  return matched === undefined ? undefined : new Set(matched.selectedRecordIds);
}

function loadReviewContext(database: AuthorityDatabase, reader: ReturnType<typeof createTrustRunReader>,
  ocrRunId: string): OcrReviewContext | undefined {
  const review = readOcrReviewAuthority(database.authority, reader, ocrRunId);
  if (review === undefined) return undefined;
  const snapshots = readOcrSnapshotsAuthority(database.authority, review);
  return {
    records: new Map(review.revision.records.map(record => [record.recordId, record])),
    selectedRecordIds: approvedSelection(database, review.run, snapshots),
    protectedSubject: isProtectedRun(review.run),
  };
}

function ocrRecordPerson(record: OcrReviewRecord | undefined, keyOf: DailyRecordKey, restricted: boolean): DailyRecord["person"] {
  if (restricted || record?.assertedEid == null) return null;
  const eid = EidSchema.safeParse(record.assertedEid);
  if (!eid.success) return null;
  const label = nameText.safeParse(ocrRecordName(record.fields));
  return { key: keyOf(eid.data), label: label.success ? label.data : null };
}

function unreadableOcrRow(owner: RunRecord, day: string): DailyRecord {
  const { envelope, lifecycle } = owner;
  const id = deriveStableUuid("daily-ocr-record", `${envelope.runId}:${envelope.attempt}:unreadable`);
  return {
    id, workflowId: envelope.workflow, day, runId: envelope.runId, parentRunId: null,
    ...(envelope.retryOf === undefined ? {} : { retryOfRunId: envelope.retryOf }),
    itemId: envelope.itemId, attempt: envelope.attempt, person: null,
    ...(isProtectedRun(owner) ? { identityRestricted: true as const } : {}),
    unavailableReason: "older-evidence-format", job: null, document: null, action: null, outcome: "unknown",
    queuedAt: envelope.enqueuedAt, finishedAt: lifecycle.state === "terminal" ? lifecycle.endedAt : null,
    link: { runId: envelope.runId, section: "logs" },
  };
}

type ProjectionContext = {
  day: string;
  keyOf: DailyRecordKey;
  ownerProtected: boolean;
  represented: ReadonlyMap<string, { runId: string; recordId: string }>;
  reviewFor: (ocrRunId: string) => OcrReviewContext | undefined;
};

function isRepresentedRecord(member: QueueRecordMember, represented: ProjectionContext["represented"]) {
  return member.kind === "record" && member.childRunIds.some(id => {
    const ref = represented.get(id);
    return ref?.runId === member.record.runId && ref.recordId === member.record.recordId;
  });
}

function ocrMemberFacts(member: QueueRecordMember, context: ProjectionContext) {
  if (member.kind !== "record") {
    return { restricted: context.ownerProtected, rejected: false, person: null, key: `${member.ownerRunId}:page:${member.sourcePage}` };
  }
  const review = context.reviewFor(member.record.runId);
  const record = review?.records.get(member.record.recordId);
  const restricted = context.ownerProtected || review?.protectedSubject === true;
  const rejected = record !== undefined && (record.discarded || review?.selectedRecordIds !== undefined && !review.selectedRecordIds.has(record.recordId));
  return { restricted, rejected, person: ocrRecordPerson(record, context.keyOf, restricted), key: `${member.record.runId}:${member.record.recordId}` };
}

function projectOcrMember(owner: RunRecord, member: QueueRecordMember, context: ProjectionContext): DailyRecord[] {
  if (member.kind === "reading" || isRepresentedRecord(member, context.represented)) return [];
  const { envelope, lifecycle } = owner;
  const { restricted, rejected, person, key } = ocrMemberFacts(member, context);
  const id = deriveStableUuid("daily-ocr-record", `${envelope.runId}:${envelope.attempt}:${key}`);
  return [{
    id, workflowId: envelope.workflow, day: context.day, runId: envelope.runId, parentRunId: null,
    ...(envelope.retryOf === undefined ? {} : { retryOfRunId: envelope.retryOf }),
    itemId: envelope.itemId, attempt: envelope.attempt, person,
    ...(restricted ? { identityRestricted: true as const } : {}),
    job: null, document: null, action: null, outcome: unresolvedOcrOutcome(member, lifecycle, rejected),
    queuedAt: envelope.enqueuedAt, finishedAt: lifecycle.state === "terminal" ? lifecycle.endedAt : null,
    link: { runId: member.target.runId, section: "logs", partitionDay: member.target.partitionDay },
  }];
}

export function dailyOcrRows(database: AuthorityDatabase, owner: RunRecord, children: readonly RunRecord[],
  { day, keyOf, resolve = readableWorkflowDescriptor }: {
    day: string; keyOf: DailyRecordKey; resolve?: typeof readableWorkflowDescriptor;
  }): DailyRecord[] {
  const { envelope } = owner;
  if (envelope.workflow !== "emergency-contact") return [];
  const descriptor = resolve(envelope.workflow);
  const older = descriptor === undefined || descriptor.contractFingerprint !== envelope.contractFingerprint
    || descriptor.version !== envelope.descriptorVersion;
  const reader = createTrustRunReader(database);
  const ownerProtected = isProtectedRun(owner);
  const reviews = new Map<string, OcrReviewContext | undefined>();
  const reviewFor = (ocrRunId: string) => {
    if (!reviews.has(ocrRunId)) reviews.set(ocrRunId, loadReviewContext(database, reader, ocrRunId));
    return reviews.get(ocrRunId);
  };
  try {
    const presentation = readQueueRecordMembers({ repositories: database.authority, reader }, owner, children, resolve);
    if (presentation === undefined) {
      return older && children.some(child => child.envelope.workflow === "ocr") ? [unreadableOcrRow(owner, day)] : [];
    }
    const represented = representedRecords(children, owner);
    return presentation.members.flatMap(member => projectOcrMember(owner, member, { day, keyOf, ownerProtected, represented, reviewFor }));
  } catch (error) {
    if (older) return [unreadableOcrRow(owner, day)];
    throw error;
  }
}
