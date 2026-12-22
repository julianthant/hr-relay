import { z } from "zod";
import type { DailyRecord } from "../../../models/dashboard/daily-records.js";
import type { QueueRecordMember } from "../../../models/dashboard/projection.js";
import type { RunRecord } from "../../../models/run/record.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import { EidSchema } from "../../../rules/identity/ids.js";
import { deriveStableUuid } from "../../../rules/identity/identifiers.js";
import { readableWorkflowDescriptor } from "../../app/registries/workflow-descriptors.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { OcrReviewUnsupportedFormatError } from "../../processing/ocr/review-authority.js";
import { createTrustRunReader } from "../trust/canonical-reader.js";
import type { DailyRecordKey } from "./daily-records-evidence.js";
import { readRetainedEmergencyContactMember } from "./daily-records-subject.js";
import type { DailyOcrFacts, DailyOcrRecordFact } from "./ocr-record-facts.js";
import { readQueueRecordPresentation } from "./ocr-record-members.js";

const nameText = z.string().trim().min(1).max(160);

function isProtectedRun(run: RunRecord) {
  return retainedRunProtectedBindings(run).some(({ inputPath }) => inputPath !== "timekeeperName");
}

function sourcePageLabel(page: number | null | undefined) {
  return page == null ? null : `Emergency Contact · page ${String(page)}`;
}

function representedRecords(children: readonly RunRecord[], owner: RunRecord) {
  return new Map(children.flatMap(child => {
    const { workflow, parent, runId } = child.envelope;
    if (workflow !== "emergency-contact-member" || parent?.runId !== owner.envelope.runId
      || parent.tracePrefix !== owner.envelope.traceId || parent.edgeId !== "approved-records") return [];
    const input = readRetainedEmergencyContactMember(child.input.parsed.value);
    return input === undefined ? [] : [[runId, { runId: input.approval.sourceRunId, recordId: input.record.recordId }] as const];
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

function storedStop(lifecycle: RunRecord["lifecycle"]): DailyRecord["outcome"] {
  if (lifecycle.state === "terminal" && (lifecycle.outcome === "failed" || lifecycle.outcome === "cancelled")) return lifecycle.outcome;
  return "unknown";
}

function ocrRecordPerson(fact: DailyOcrRecordFact | undefined, keyOf: DailyRecordKey, restricted: boolean): {
  person: DailyRecord["person"]; unavailableReason?: DailyRecord["unavailableReason"];
} {
  if (restricted || fact === undefined || fact.assertedEid == null) return { person: null };
  if (fact.lookupEid !== fact.assertedEid) return { person: null, unavailableReason: "identity-not-verified" };
  const eid = EidSchema.safeParse(fact.assertedEid);
  if (!eid.success) return { person: null };
  const label = nameText.safeParse(fact.label);
  return { person: { key: keyOf(eid.data), label: label.success ? label.data : null } };
}

function unreadableOcrRow(owner: RunRecord, day: string): DailyRecord {
  const { envelope, lifecycle } = owner;
  const id = deriveStableUuid("daily-ocr-record", `${envelope.runId}:${envelope.attempt}:unreadable`);
  return {
    id, workflowId: envelope.workflow, day, runId: envelope.runId, parentRunId: null,
    ...(envelope.retryOf === undefined ? {} : { retryOfRunId: envelope.retryOf }),
    itemId: envelope.itemId, attempt: envelope.attempt, person: null,
    ...(isProtectedRun(owner) ? { identityRestricted: true as const } : {}),
    unavailableReason: "older-evidence-format", job: null, document: null, action: null, outcome: storedStop(lifecycle),
    queuedAt: envelope.enqueuedAt, finishedAt: lifecycle.state === "terminal" ? lifecycle.endedAt : null,
    link: { runId: envelope.runId, section: "logs" },
  };
}

type ProjectionContext = {
  day: string;
  keyOf: DailyRecordKey;
  ownerProtected: boolean;
  represented: ReadonlyMap<string, { runId: string; recordId: string }>;
  factsFor: (ocrRunId: string) => DailyOcrFacts | undefined;
};

function isRepresentedRecord(member: QueueRecordMember, represented: ProjectionContext["represented"]) {
  return member.kind === "record" && member.childRunIds.some(id => {
    const ref = represented.get(id);
    return ref?.runId === member.record.runId && ref.recordId === member.record.recordId;
  });
}

function ocrMemberFacts(member: QueueRecordMember, context: ProjectionContext) {
  if (member.kind !== "record") {
    const page = member.kind === "page-failure" ? member.sourcePage : null;
    return { restricted: context.ownerProtected, rejected: false, person: null, unavailableReason: undefined,
      document: sourcePageLabel(page), key: member.kind === "reading" ? `${member.ownerRunId}:reading` : `${member.ownerRunId}:page:${member.sourcePage}` };
  }
  const facts = context.factsFor(member.record.runId);
  const record = facts?.records.get(member.record.recordId);
  const restricted = context.ownerProtected || facts?.protectedSubject === true;
  const rejected = record !== undefined && (record.discarded || facts?.selectedRecordIds !== undefined && !facts.selectedRecordIds.has(member.record.recordId));
  const identity = ocrRecordPerson(record, context.keyOf, restricted);
  return { restricted, rejected, person: identity.person, unavailableReason: identity.unavailableReason,
    document: sourcePageLabel(record?.sourcePage), key: `${member.record.runId}:${member.record.recordId}` };
}

function projectOcrMember(owner: RunRecord, member: QueueRecordMember, context: ProjectionContext): DailyRecord[] {
  if (isRepresentedRecord(member, context.represented)) return [];
  const { envelope, lifecycle } = owner;
  const { restricted, rejected, person, unavailableReason, document, key } = ocrMemberFacts(member, context);
  const id = deriveStableUuid("daily-ocr-record", `${envelope.runId}:${envelope.attempt}:${key}`);
  return [{
    id, workflowId: envelope.workflow, day: context.day, runId: envelope.runId, parentRunId: null,
    ...(envelope.retryOf === undefined ? {} : { retryOfRunId: envelope.retryOf }),
    itemId: envelope.itemId, attempt: envelope.attempt, person,
    ...(restricted ? { identityRestricted: true as const } : {}),
    ...(unavailableReason === undefined ? {} : { unavailableReason }),
    job: null, document, action: null, outcome: unresolvedOcrOutcome(member, lifecycle, rejected),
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
  try {
    const presented = readQueueRecordPresentation({ repositories: database.authority, reader }, owner, children, resolve);
    if (presented === undefined) return [];
    const represented = representedRecords(children, owner);
    return presented.presentation.members.flatMap(member => projectOcrMember(owner, member, {
      day, keyOf, ownerProtected, represented, factsFor: ocrRunId => presented.facts.get(ocrRunId),
    }));
  } catch (error) {
    if (older && error instanceof OcrReviewUnsupportedFormatError) return [unreadableOcrRow(owner, day)];
    throw error;
  }
}
