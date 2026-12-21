import { DailyRecordsWireSchema, type DailyRecordsQuery } from "../../../../src/models/dashboard/daily-records.js";
import { WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";

export const RECORD_WORKFLOW = WorkflowIdSchema.parse("person-lookup");
export const RECORD_RUN = "00000000-0000-4000-8000-000000000011";
export const RECORD_DIGEST = "a".repeat(64);

export function dailyRecordsFixture(query: DailyRecordsQuery) {
  const { month, offset = 0, selectionDigest: _digest, ...selection } = query;
  const total = query.outcome === "failed" ? 1 : 101;
  return DailyRecordsWireSchema.parse({
    schemaVersion: 1, today: "2026-12-21", month,
    coverage: { firstDay: "2026-12-01", lastDay: "2026-12-21" },
    workflows: [{ workflowId: RECORD_WORKFLOW, label: "Person Lookup", days: [{ day: query.from, records: 1 }] }],
    selection, selectionDigest: RECORD_DIGEST, totals: { records: total, distinctPeople: 1, unidentified: total === 101 ? 2 : 0 },
    offset, nextOffset: total > offset + 100 ? offset + 100 : null,
    rows: Array.from({ length: Math.min(100, total - offset) }, (_, index) => ({
      id: `record-${offset + index}`, workflowId: RECORD_WORKFLOW, day: query.from,
      runId: RECORD_RUN, parentRunId: null, itemId: "00000000-0000-4000-8000-000000000012", attempt: offset + index + 1,
      person: offset + index >= 99 ? null : { key: "b".repeat(64), label: index === 1 ? null : "Synthetic person" },
      ...(offset + index === 99 ? { identityRestricted: true } : {}),
      job: "Synthetic job", document: "Synthetic document", outcome: query.outcome ?? "completed",
      action: null, queuedAt: "2026-12-21T07:30:00.000Z", finishedAt: null, link: { runId: RECORD_RUN, section: "logs", ...(index === 0 && offset === 0 ? { partitionDay: "2026-12-18" } : {}) },
    })),
  });
}
