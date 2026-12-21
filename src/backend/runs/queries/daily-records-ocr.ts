import type { DailyRecord } from "../../../models/dashboard/daily-records.js";
import type { RunRecord } from "../../../models/run/record.js";
import { EmergencyContactMemberInputSchema } from "../../../models/workflows/emergency-contact-member/input.js";
import { readableWorkflowDescriptor } from "../../app/registries/workflow-descriptors.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { createTrustRunReader } from "../trust/canonical-reader.js";
import { readQueueRecordMembers } from "./ocr-record-members.js";

function representedRecords(children: readonly RunRecord[]) {
  return new Set(children.flatMap(child => {
    if (child.envelope.workflow !== "emergency-contact-member") return [];
    const input = EmergencyContactMemberInputSchema.safeParse(child.input.parsed.value);
    return input.success ? [input.data.record.recordId] : [];
  }));
}

export function dailyOcrRows(database: AuthorityDatabase, owner: RunRecord, children: readonly RunRecord[],
  day: string): DailyRecord[] {
  const { envelope, lifecycle } = owner;
  if (envelope.workflow !== "emergency-contact" || !children.some(child => child.envelope.workflow === "ocr")
    || readableWorkflowDescriptor(envelope.workflow)?.contractFingerprint !== envelope.contractFingerprint) return [];
  const presentation = readQueueRecordMembers({
    repositories: database.authority, reader: createTrustRunReader(database),
  }, owner, children, readableWorkflowDescriptor);
  const represented = representedRecords(children);
  return (presentation?.members ?? []).flatMap(member => {
    if (member.kind !== "record" || represented.has(member.record.recordId)) return [];
    const target = member.target.runId;
    const outcome = member.status === "cancelled" ? "cancelled" : member.status === "failed" ? "failed" : "pending";
    const id = sha256Hex(`daily-ocr-record:${envelope.runId}:${String(envelope.attempt)}:${member.record.recordId}`);
    return [{ id, workflowId: envelope.workflow, day, runId: envelope.runId, parentRunId: null,
      itemId: envelope.itemId, attempt: envelope.attempt, person: null, job: null, document: null, action: null, outcome,
      queuedAt: envelope.enqueuedAt, finishedAt: lifecycle.state === "terminal" ? lifecycle.endedAt : null,
      link: { runId: target, section: "logs", partitionDay: member.target.partitionDay } }];
  });
}
