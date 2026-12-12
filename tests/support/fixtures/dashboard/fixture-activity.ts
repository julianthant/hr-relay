import { operatorFailureSentence } from "../../../../src/models/failures/error-catalog.js";
import {
  ActivityReportWireSchema, ActivityVolumeSchema, type ActivityReportWire,
} from "../../../../src/models/dashboard/activity.js";
import { buildActivityVolumeBoundarySkeleton, createActivityDatePartReader } from "../../../../src/rules/activity/activity-volume.js";
import { FIXTURE_DAY, uuidOf } from "./fixture-identity.js";
const ACTIVITY_SAMPLE_RUN_ID = "aa11bb22-0001-4000-8000-aa11bb220001";
const ACTIVITY_BLOCKED_RUN_ID = "aa11bb22-0002-4000-8000-aa11bb220002";
const at = (minute: number): string => `${FIXTURE_DAY}T${String(9 + Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:00.000Z`;

export const FIXTURE_ACTIVITY_RANGE = { from: "2026-07-01", to: FIXTURE_DAY } as const;
export const FIXTURE_ACTIVITY_UNAVAILABLE_RANGE = { from: "2026-07-02", to: FIXTURE_DAY } as const;
const FIXTURE_ACTIVITY_TIME_ZONE = "America/Los_Angeles";
const ASSISTANT_DAYS = Array.from({ length: (Date.parse(FIXTURE_ACTIVITY_RANGE.to) - Date.parse(FIXTURE_ACTIVITY_RANGE.from)) / 86_400_000 + 1 },
  (_, index) => new Date(Date.parse(FIXTURE_ACTIVITY_RANGE.from) + index * 86_400_000).toISOString().slice(0, 10));
const FIXTURE_ACTIVITY_DAYS = [
  { day: "2026-07-29", runs: 3 },
  { day: "2026-07-30", runs: 4 },
  { day: FIXTURE_DAY, runs: 5 },
] as const;
const NO_FAILED_STEP = "the failed run has no task span that records the step where it failed";
const outcomeSplit = (done: number, failed: number, attention = 0) => ({ done, failed, attention });
const median = (measuredRuns: number, value: number) => ({ measuredRuns, medianMs: { state: "present" as const, value } });
const activityDay = (day: string, { runs, done, failed, measuredRuns, value }: { runs: number; done: number; failed: number; measuredRuns: number; value: number }) => ({
  day, runs, outcomes: outcomeSplit(done, failed), typicalTime: median(measuredRuns, value),
});

function fixtureActivityVolume(range: { from: string; to: string }, days: readonly { day: string; runs: number }[]) {
  const boundary = buildActivityVolumeBoundarySkeleton(range, FIXTURE_ACTIVITY_TIME_ZONE);
  const datePart = createActivityDatePartReader(FIXTURE_ACTIVITY_TIME_ZONE);
  const coveredRuns = days.reduce((total, day) => total + day.runs, 0);
  return ActivityVolumeSchema.parse({
    state: "complete",
    ...boundary,
    coveredRuns,
    buckets: boundary.buckets.map((bucket) => {
      const startDay = datePart(bucket.start);
      const endDay = datePart(bucket.endExclusive);
      const runs = days.reduce((total, day) => total + (day.day >= startDay && day.day < endDay ? day.runs : 0), 0);
      return { ...bucket, runs };
    }),
  });
}

export const FIXTURE_ACTIVITY_REPORT: ActivityReportWire = ActivityReportWireSchema.parse({
  wireVersion: 1,
  from: FIXTURE_ACTIVITY_RANGE.from,
  to: FIXTURE_ACTIVITY_RANGE.to,
  generatedAt: at(120),
  assistantMessages: { state: "retained-history", days: ASSISTANT_DAYS.map(day => ({ day, count: 0 })) },
  assistantTools: { state: "unavailable", reason: "not-recorded" },
  assistantActions: { state: "retained-history", days: ASSISTANT_DAYS.map(day => ({ day, proposed: 0 })), approved: { state: "unavailable", reason: "not-recorded" } },
  totalRuns: 12,
  terminalRuns: 10,
  inFlightRuns: 2,

  people: { state: "present", distinct: 8, evidenceRows: 12 },
  days: [
    activityDay("2026-07-29", { runs: 3, done: 2, failed: 0, measuredRuns: 3, value: 100_000 }),
    activityDay("2026-07-30", { runs: 4, done: 4, failed: 0, measuredRuns: 3, value: 200_000 }),
    activityDay(FIXTURE_DAY, { runs: 5, done: 1, failed: 2, measuredRuns: 3, value: 874_000 }),
  ],
  volume: fixtureActivityVolume(FIXTURE_ACTIVITY_RANGE, FIXTURE_ACTIVITY_DAYS),

  completion: { readBack: 5, warnings: 1, warningsUnknown: 1 },
  outcomeSplit: outcomeSplit(7, 2),
  typicalMedian: median(9, 874_000),
  workflows: [
    {
      workflowId: "person-lookup",
      registration: { state: "registered", label: "Person Lookup", code: "pl", categoryId: "people" },
      runs: 9,
      completion: { readBack: 5, warnings: 1, warningsUnknown: 0 },
      needsAttention: 1, typicalTime: { measure: "successful-root-run-mean", measuredRuns: 0, unmeasuredRuns: 0, meanMs: { state: "absent", reason: "no successful root run in range carries a duration" } },
      typicalMedian: median(6, 800_000),
      outcomes: outcomeSplit(6, 1),
      days: [
        activityDay("2026-07-29", { runs: 2, done: 2, failed: 0, measuredRuns: 2, value: 100_000 }),
        activityDay("2026-07-30", { runs: 3, done: 3, failed: 0, measuredRuns: 2, value: 200_000 }),
        activityDay(FIXTURE_DAY, { runs: 4, done: 1, failed: 1, measuredRuns: 2, value: 300_000 }),
      ],
      failedAt: [{ state: "unavailable", reason: NO_FAILED_STEP, runs: 1 }],
      failed: 1, cancelled: 0, partial: 0, open: 2,
    },

    {
      workflowId: "retired-workflow",
      registration: {
        state: "unregistered",
        reason: "workflow retired-workflow is no longer registered; its label and category are unavailable",
      },
      runs: 3,
      completion: { readBack: 0, warnings: 0, warningsUnknown: 1 },
      needsAttention: 1, typicalTime: { measure: "successful-root-run-mean", measuredRuns: 0, unmeasuredRuns: 0, meanMs: { state: "absent", reason: "no successful root run in range carries a duration" } },
      typicalMedian: median(3, 500_000),
      outcomes: outcomeSplit(1, 1),
      days: [
        activityDay("2026-07-29", { runs: 1, done: 0, failed: 0, measuredRuns: 1, value: 400_000 }),
        activityDay("2026-07-30", { runs: 1, done: 1, failed: 0, measuredRuns: 1, value: 500_000 }),
        activityDay(FIXTURE_DAY, { runs: 1, done: 0, failed: 1, measuredRuns: 1, value: 600_000 }),
      ],
      failedAt: [{ state: "unavailable", reason: NO_FAILED_STEP, runs: 1 }],
      failed: 1, cancelled: 1, partial: 0, open: 0,
    },
  ],
  categories: [
    { category: { state: "registered", categoryId: "people" }, runs: 9 },
    {
      category: { state: "unregistered", reason: "the workflows behind these runs are no longer registered" },
      runs: 3,
    },
  ],
  statuses: [
    { status: "done", runs: 7, sample: [] },
    { status: "failed", runs: 2, sample: [] },

    { status: "running", runs: 2, sample: [uuidOf(20), ACTIVITY_SAMPLE_RUN_ID] },
    { status: "cancelled", runs: 1, sample: [] },
  ],
  outcomes: [
    { outcome: "done", runs: 7 },
    { outcome: "failed", runs: 2 },
    { outcome: "cancelled", runs: 1 },
  ],
  failures: [
    { code: "SESSION_LOST", sentence: operatorFailureSentence("SESSION_LOST"), workflowId: "person-lookup", registration: { state: "registered", label: "Person Lookup", code: "pl", categoryId: "people" }, runs: 1, transient: 1, sample: [ACTIVITY_SAMPLE_RUN_ID] },
    { code: "SUBJECT_MISMATCH", sentence: operatorFailureSentence("SUBJECT_MISMATCH"), workflowId: "retired-workflow", registration: { state: "unregistered", reason: "workflow retired-workflow is no longer registered; its label and category are unavailable" }, runs: 1, transient: 0, sample: [ACTIVITY_BLOCKED_RUN_ID] },
  ],
  durations: {
    measuredRuns: 9,
    unmeasuredRuns: 1,
    medianMs: { state: "present", value: 874_000 },
    longestMs: { state: "present", value: 1_632_000, runId: ACTIVITY_SAMPLE_RUN_ID },
    totalMs: 8_431_000,
  },

  ledger: {
    systems: [
      { system: "ucpath", entries: 6, prod: 6, test: 0 },
      { system: "kuali", entries: 3, prod: 2, test: 1 },
    ],
  },
});

export const FIXTURE_ACTIVITY_UNAVAILABLE_REPORT: ActivityReportWire = ActivityReportWireSchema.parse({
  ...FIXTURE_ACTIVITY_REPORT,
  from: FIXTURE_ACTIVITY_UNAVAILABLE_RANGE.from,
  to: FIXTURE_ACTIVITY_UNAVAILABLE_RANGE.to,
  assistantMessages: { ...FIXTURE_ACTIVITY_REPORT.assistantMessages, days: FIXTURE_ACTIVITY_REPORT.assistantMessages.days.slice(1) },
  assistantActions: { ...FIXTURE_ACTIVITY_REPORT.assistantActions, days: FIXTURE_ACTIVITY_REPORT.assistantActions.days.slice(1) },
  volume: fixtureActivityVolume(FIXTURE_ACTIVITY_UNAVAILABLE_RANGE, FIXTURE_ACTIVITY_DAYS),
  people: {
    state: "absent",
    evidenceRows: 12,
    unavailableRows: 0,
    reason: "current run/member rows lack validated canonical identity; distinct people is unavailable",
  },
});
