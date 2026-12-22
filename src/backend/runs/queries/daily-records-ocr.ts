import type { DailyRecord } from "../../../models/dashboard/daily-records.js";
import type { QueueRecordMember } from "../../../models/dashboard/projection.js";
import type { RunRecord } from "../../../models/run/record.js";
import { EmergencyContactMemberInputSchema } from "../../../models/workflows/emergency-contact-member/input.js";
import { readableWorkflowDescriptor } from "../../app/registries/workflow-descriptors.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { deriveStableUuid } from "../../../rules/identity/identifiers.js";
import { createTrustRunReader } from "../trust/canonical-reader.js";
import { readQueueRecordMembers } from "./ocr-record-members.js";

function representedRecords(children: readonly RunRecord[], owner: RunRecord) {
  return new Map(children.flatMap(child => {
    const { workflow, parent, runId } = child.envelope;
    if (workflow !== "emergency-contact-member" || parent?.runId !== owner.envelope.runId
      || parent.tracePrefix !== owner.envelope.traceId || parent.edgeId !== "approved-records") return [];
    const input = EmergencyContactMemberInputSchema.safeParse(child.input.parsed.value);
    return input.success ? [[runId, { runId: input.data.approval.sourceRunId, recordId: input.data.record.recordId }] as const] : [];
  }));
}

export function unresolvedOcrOutcome(member: QueueRecordMember, lifecycle: RunRecord["lifecycle"]): DailyRecord["outcome"] {
  if (member.statusLabel === "Not approved") return "rejected";
  if (member.status === "cancelled" || member.status === "failed") return member.status;
  if (lifecycle.state === "terminal" && lifecycle.outcome === "cancelled") return "cancelled";
  if (lifecycle.state === "terminal" && lifecycle.outcome === "failed") return "failed";
  if (lifecycle.state === "terminal" || lifecycle.state === "parked-write"
    || member.status === "interrupted" || member.status === "blocked"
    || member.status === "done" && member.target.section !== "review") return "unknown";
  return "pending";
}

export function dailyOcrRows(database: AuthorityDatabase, owner: RunRecord, children: readonly RunRecord[],
  day: string): DailyRecord[] {
  const { envelope, lifecycle } = owner;
  const descriptor = readableWorkflowDescriptor(envelope.workflow);
  if (envelope.workflow !== "emergency-contact" || descriptor?.contractFingerprint !== envelope.contractFingerprint
    || descriptor.version !== envelope.descriptorVersion) return [];
  const presentation = readQueueRecordMembers({
    repositories: database.authority, reader: createTrustRunReader(database),
  }, owner, children, readableWorkflowDescriptor);
  const represented = representedRecords(children, owner);
  return (presentation?.members ?? []).flatMap(member => {
    if (member.kind === "reading") return [];
    if (member.kind === "record" && member.childRunIds.some(id => {
      const ref = represented.get(id);
      return ref?.runId === member.record.runId && ref.recordId === member.record.recordId;
    })) return [];
    const target = member.target.runId;
    const outcome = unresolvedOcrOutcome(member, lifecycle);
    const memberKey = member.kind === "record" ? `${member.record.runId}:${member.record.recordId}` : `${member.ownerRunId}:page:${member.sourcePage}`;
    const id = deriveStableUuid("daily-ocr-record", `${envelope.runId}:${envelope.attempt}:${memberKey}`);
    return [{ id, workflowId: envelope.workflow, day, runId: envelope.runId, parentRunId: null,
      ...(envelope.retryOf === undefined ? {} : { retryOfRunId: envelope.retryOf }),
      itemId: envelope.itemId, attempt: envelope.attempt, person: null, job: null, document: null, action: null, outcome,
      queuedAt: envelope.enqueuedAt, finishedAt: lifecycle.state === "terminal" ? lifecycle.endedAt : null,
      link: { runId: target, section: "logs", partitionDay: member.target.partitionDay } }];
  });
}
