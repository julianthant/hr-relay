import { expect, it } from "vitest";
import { unresolvedOcrOutcome } from "../../../../src/backend/runs/queries/daily-records-ocr.js";
import type { QueueRecordMember } from "../../../../src/models/dashboard/projection.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { IsoInstantSchema, LocalDateSchema, RunIdSchema, StableRecordIdSchema, WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";

const runId = RunIdSchema.parse("00000000-0000-4000-8000-000000000010");
const endedAt = IsoInstantSchema.parse("2026-08-03T16:00:00Z");
const partitionDay = LocalDateSchema.parse("2026-08-03");
const workflowId = WorkflowIdSchema.parse("ocr");
const running: RunRecord["lifecycle"] = { state: "queued" };
const done: RunRecord["lifecycle"] = { state: "terminal", outcome: "done", endedAt };
const failed: RunRecord["lifecycle"] = { state: "terminal", outcome: "failed", endedAt };
const cancelled: RunRecord["lifecycle"] = { state: "terminal", outcome: "cancelled", endedAt };
const interrupted: RunRecord["lifecycle"] = { state: "terminal", outcome: "interrupted", endedAt };

function memberOf(
  status: QueueRecordMember["status"],
  statusLabel: Extract<QueueRecordMember, { kind: "record" }>["statusLabel"],
  section: "review" | "logs" = "review",
): QueueRecordMember {
  const ref = { runId, recordId: StableRecordIdSchema.parse(`${"a".repeat(64)}#emergency-contact#1`) };
  const base = { runId, workflowId, partitionDay, label: "OCR", status };
  return {
    kind: "record", record: ref, title: "Page 1", status, statusLabel, childRunIds: [],
    target: section === "review"
      ? { ...base, section: "review", panelKind: "review", record: ref }
      : { ...base, section: "logs", panelKind: "run" },
  };
}

it.each([
  { label: "stored discarded or unselected record regardless of label", member: memberOf("cancelled", "Skipped", "review"), lifecycle: done, rejected: true, expected: "rejected" },
  { label: "display text Not approved without stored rejection", member: memberOf("cancelled", "Not approved", "logs"), lifecycle: done, rejected: false, expected: "cancelled" },
  { label: "failed member", member: memberOf("failed", "Failed", "logs"), lifecycle: done, rejected: false, expected: "failed" },
  { label: "cancelled member", member: memberOf("cancelled", "Skipped", "logs"), lifecycle: done, rejected: false, expected: "cancelled" },
  { label: "terminal cancelled owner", member: memberOf("awaiting-approval", "Needs review"), lifecycle: cancelled, rejected: false, expected: "cancelled" },
  { label: "terminal failed owner", member: memberOf("awaiting-approval", "Needs review"), lifecycle: failed, rejected: false, expected: "failed" },
  { label: "terminal done owner with unfinished record", member: memberOf("done", "Verified", "review"), lifecycle: done, rejected: false, expected: "unknown" },
  { label: "terminal interrupted owner", member: memberOf("running", "Looking up"), lifecycle: interrupted, rejected: false, expected: "unknown" },
  { label: "in-review verified lookup while active", member: memberOf("done", "Verified", "review"), lifecycle: running, rejected: false, expected: "pending" },
  { label: "non-review done record without child run", member: memberOf("done", "Saved", "logs"), lifecycle: running, rejected: false, expected: "unknown" },
  { label: "blocked member while active", member: memberOf("blocked", "Blocked", "logs"), lifecycle: running, rejected: false, expected: "unknown" },
])("maps $label to $expected from stored state without showing incomplete OCR work as complete", ({ member, lifecycle, rejected, expected }) => {
  expect(unresolvedOcrOutcome(member, lifecycle, rejected)).toBe(expected);
});
