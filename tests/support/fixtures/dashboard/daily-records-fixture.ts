import { DashboardClientError } from "../../../../src/dashboard/client/errors.js";
import { DAILY_RECORDS_FUTURE, DailyRecordsWireSchema, type DailyRecordsQuery } from "../../../../src/models/dashboard/daily-records.js";
import { WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";

export const RECORD_WORKFLOW = WorkflowIdSchema.parse("person-lookup");
export const RECORD_RUN = "00000000-0000-4000-8000-000000000011";
export const RECORD_DIGEST = "a".repeat(64);
export const RECORD_TOTALS = { records: 101, distinctPeople: 2, identified: 97, unidentified: 1, restricted: 1, olderFormat: 1, notVerified: 1 };
const EMPTY_TOTALS = { records: 0, distinctPeople: 0, identified: 0, unidentified: 0, restricted: 0, olderFormat: 0, notVerified: 0 };
const COVERED = { firstDay: "2026-12-01", lastDay: "2026-12-21" };

export const RECORDS_FUTURE = new DashboardClientError({
  kind: "http", code: "SECTION_UNAVAILABLE", status: 409, message: DAILY_RECORDS_FUTURE,
});
export const RECORDS_STALE = new DashboardClientError({
  kind: "http", code: "DASHBOARD_SNAPSHOT_OVERTAKEN", status: 503, message: "The dashboard selection changed.", retryable: true,
});

export const RECORDS_UNREADABLE = new DashboardClientError({
  kind: "http", code: "DAILY_RECORDS_RUN_UNREADABLE", status: 500,
  message: `Daily records could not read run ${RECORD_RUN} (${RECORD_WORKFLOW}). Open that run's Logs.`,
});

export const RECORDS_UNREADABLE_RUN = new DashboardClientError({
  kind: "http", code: "DAILY_RECORDS_RUN_UNREADABLE", status: 500,
  message: `Daily records could not read run ${RECORD_RUN}. Open that run's Logs.`,
});

function recordRow(query: DailyRecordsQuery, number: number) {
  return {
    id: `record-${number}`, workflowId: RECORD_WORKFLOW, day: query.from,
    runId: RECORD_RUN, parentRunId: null, itemId: "00000000-0000-4000-8000-000000000012", attempt: number + 1,
    person: number >= 97 ? null : { key: (number === 1 ? "c" : "b").repeat(64), label: number === 1 ? null : "Synthetic person" },
    ...(number === 97 ? { unavailableReason: "older-evidence-format" } : {}),
    ...(number === 98 ? { unavailableReason: "identity-not-verified" } : {}),
    ...(number === 99 ? { identityRestricted: true } : {}),
    job: number >= 97 ? null : { kind: number === 1 ? "employment-record-number" : "position-number", number: number === 1 ? "02" : "001234" },
    document: number >= 97 ? null : "Emergency Contact · page 1", outcome: query.outcome ?? "completed",
    ...(number === 0 ? { retryOfRunId: "00000000-0000-4000-8000-000000000013" } : {}),
    action: number === 0 ? { system: "ucpath", completion: "save-verify", at: "2026-12-21T07:30:00.000Z" } : null,
    queuedAt: "2026-12-21T07:30:00.000Z", finishedAt: null,
    link: { runId: RECORD_RUN, section: "logs", ...(number === 0 ? { partitionDay: "2026-12-18" } : {}) },
  };
}

export function dailyRecordsFixture(query: DailyRecordsQuery, population: "records" | "empty" | "no-match" = "records") {
  const { month, offset = 0, selectionDigest: _digest, ...selection } = query;
  const totals = population !== "records" ? EMPTY_TOTALS
    : query.outcome === "failed" ? { ...EMPTY_TOTALS, records: 1, distinctPeople: 1, identified: 1 } : RECORD_TOTALS;
  const workflows = [{ workflowId: RECORD_WORKFLOW, label: "Person Lookup",
    days: month === "2026-12" && population !== "empty" ? [{ day: "2026-12-21", records: 1 }] : [],
  }];
  return DailyRecordsWireSchema.parse({
    schemaVersion: 1, today: "2026-12-21", month,
    coverage: population === "empty" ? { firstDay: null, lastDay: null } : COVERED,
    workflows, selection, selectionDigest: RECORD_DIGEST, totals, offset, nextOffset: totals.records > offset + 100 ? offset + 100 : null,
    rows: Array.from({ length: Math.min(100, totals.records - offset) }, (_, index) => recordRow(query, offset + index)),
  });
}

export const LONG_RECORD_NAME = "Synthetic Alexandrina Montgomery Featherstonehaugh De La Rivera";
export const UNBROKEN_RECORD_NAME = `Synthetic${"Alexandrina".repeat(6)}`;

export function longNameRecordsFixture(query: DailyRecordsQuery) {
  const rows = Array.from({ length: 3 }, (_, index) => ({
    ...recordRow(query, index), attempt: 2,
    person: { key: String(index).repeat(64), label: index === 2 ? UNBROKEN_RECORD_NAME : LONG_RECORD_NAME },
    job: { kind: "employment-record-number", number: `100000000000000${index}` },
  }));
  return DailyRecordsWireSchema.parse({
    ...dailyRecordsFixture(query), rows, offset: 0, nextOffset: null,
    totals: { ...EMPTY_TOTALS, records: 3, distinctPeople: 3, identified: 3 },
  });
}
