import type { ActivityReportRow, createActivityAnalytics } from "./activity-analytics.js";
import { activityMedian } from "../../../rules/activity/activity-stats.js";
import { WorkflowIdSchema } from "../../../rules/identity/ids.js";
import { operatorFailureSentence } from "../../../models/failures/error-catalog.js";
import { ActivityReportWireSchema, ACTIVITY_MEDIAN_ABSENT_REASON, ACTIVITY_SAMPLE_LIMIT,
  type ActivityAssistantUsage, type ActivityReportWire, type ActivityWorkflowTotal } from "../../../models/dashboard/activity.js";
import { buildActivityVolumeBoundarySkeleton } from "../../../rules/activity/activity-volume.js";
import { PACIFIC_TIME_ZONE } from "../../../models/dashboard/search-calendar.js";
import { TERMINAL_QUEUE_STATUSES } from "../../../models/dashboard/projection.js";
import type { RunSummary } from "../../../models/run/summary.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { activityTypicalTime, collectSuccessfulActivityTiming } from "./activity-timing.js";
import { dashboardReadSlice } from "../../storage/sqlite/dashboard-read-slice.js";
import { storedWorkflowView } from "./stored-run-read.js";

type ActivityWorkflowCounts = Omit<ActivityWorkflowTotal, "workflowId" | "registration" | "needsAttention" | "typicalTime" | "outcomes" | "days" | "failedAt" | "typicalMedian">;

function emptyActivityWorkflowCounts(): ActivityWorkflowCounts {
  return { runs: 0, completion: { readBack: 0, warnings: 0, warningsUnknown: 0 }, failed: 0, cancelled: 0, partial: 0, open: 0 };
}

const ACTIVITY_STATUS_BUCKET = {
  partial: "partial", done: "completion", failed: "failed", interrupted: "open", cancelled: "cancelled",
  blocked: "open", queued: "open", running: "open", cancelling: "open", "awaiting-approval": "open",
} as const satisfies Record<ActivityReportRow["status"], "partial" | "completion" | "failed" | "cancelled" | "open">;

function bucketForInstant(buckets: readonly { start: string; endExclusive: string }[], instant: number): number {
  let low = 0;
  let high = buckets.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (Date.parse(buckets[middle].start) <= instant) low = middle + 1;
    else high = middle;
  }
  const index = low - 1;
  const bucket = buckets[index];
  if (bucket === undefined || instant >= Date.parse(bucket.endExclusive)) throw new Error("activity-volume-enqueue-outside-interval");
  return index;
}

export type ActivityReportInput = {
  from: string;
  to: string;
  generatedAt: string;
  rows: Iterable<ActivityReportRow>;
  people: Iterable<RunSummary["person"]>;
  descriptors: { resolve(workflow: string): AnyWorkflowDescriptor | undefined };
  assistantUsage(): ActivityAssistantUsage;
  ledger(): ActivityReportWire["ledger"];
};

type Slice = ReturnType<typeof dashboardReadSlice>;

function* countPeople(input: ActivityReportInput, check: Slice) {
  const identities = new Set<string>();
  let evidenceRows = 0;
  let unavailableRows = 0;
  for (const person of input.people) {
    yield* check();
    if (person.state === "available") {
      identities.add(person.identity);
      evidenceRows += 1;
    } else {
      unavailableRows += 1;
    }
  }
  return unavailableRows === 0
    ? { state: "present", distinct: identities.size, evidenceRows }
    : { state: "absent", evidenceRows, unavailableRows,
      reason: `${String(unavailableRows)} of ${String(evidenceRows + unavailableRows)} current Separations run/member rows lack validated canonical identity; distinct people is unavailable` };
}

function reportTotals(analytics: ReturnType<typeof createActivityAnalytics>, volumeSkeleton: ReturnType<typeof buildActivityVolumeBoundarySkeleton>) {
  const volumeCounts = volumeSkeleton.buckets.map(() => 0);
  const workflows = new Map<string, ActivityWorkflowCounts>();
  const statuses = new Map<string, { runs: number; sample: string[] }>();
  const outcomes = new Map<string, number>();
  const failures = new Map<string, { workflowId: string; code: string; runs: number; transient: number; sample: string[] }>();
  const measured: { runId: string; ms: number }[] = [];
  const timing = collectSuccessfulActivityTiming();
  const completion = { readBack: 0, warnings: 0, warningsUnknown: 0 };
  return { analytics, volumeSkeleton, volumeCounts, workflows, statuses, outcomes, failures, measured, timing, completion,
    unmeasured: 0, terminalRuns: 0, totalRuns: 0 };
}

type Totals = ReturnType<typeof reportTotals>;

function observeRow(totals: Totals, row: ActivityReportRow) {
  const { volumeCounts, volumeSkeleton, timing, workflows, statuses, completion, analytics, outcomes, measured, failures } = totals;
  const { workflowId, runId, status, durationMs, terminal } = row;
  const enqueuedAt = Date.parse(row.enqueuedAt);
  if (!Number.isFinite(enqueuedAt)) throw new Error("activity-summary-enqueued-at-invalid");
  volumeCounts[bucketForInstant(volumeSkeleton.buckets, enqueuedAt)] += 1;
  totals.totalRuns += 1;
  timing.observe(row);

  const counts = workflows.get(workflowId) ?? emptyActivityWorkflowCounts();
  counts.runs += 1;
  workflows.set(workflowId, counts);

  const statusBucket = statuses.get(status) ?? { runs: 0, sample: [] };
  statusBucket.runs += 1;
  if (!TERMINAL_QUEUE_STATUSES.has(status) && statusBucket.sample.length < ACTIVITY_SAMPLE_LIMIT) statusBucket.sample.push(runId);
  statuses.set(status, statusBucket);

  const axis = ACTIVITY_STATUS_BUCKET[status];
  if (axis === "completion") {
    counts.completion[row.completion] += 1;
    completion[row.completion] += 1;
  } else {
    counts[axis] += 1;
  }

  analytics.observe(row);
  if (terminal === undefined) return;
  totals.terminalRuns += 1;
  outcomes.set(terminal.outcome, (outcomes.get(terminal.outcome) ?? 0) + 1);
  if (durationMs === null) totals.unmeasured += 1;
  else measured.push({ runId, ms: durationMs });
  const { failure } = terminal;
  if (failure === undefined) return;
  const key = JSON.stringify([workflowId, failure.code]);
  const bucket = failures.get(key) ?? { workflowId, code: failure.code, runs: 0, transient: 0, sample: [] };
  bucket.runs += 1;
  if (failure.transient) bucket.transient += 1;
  if (bucket.sample.length < ACTIVITY_SAMPLE_LIMIT) bucket.sample.push(runId);
  failures.set(key, bucket);
}

function* groupWorkflows(input: ActivityReportInput, check: Slice, { workflows, timing, analytics }: Totals) {
  const categories = new Map<string, number>();
  let unregisteredCategoryRuns = 0;
  const workflowTotals: ActivityWorkflowTotal[] = [];
  for (const [workflowId, counts] of [...workflows.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    yield* check();
    const registeredId = WorkflowIdSchema.parse(workflowId);
    const typicalTime = activityTypicalTime(timing.read(workflowId));
    const workflow = storedWorkflowView(id => input.descriptors.resolve(id), workflowId);
    if (workflow.state === "unavailable") {
      unregisteredCategoryRuns += counts.runs;
      workflowTotals.push({
        ...counts, ...analytics.workflow(workflowId), needsAttention: counts.failed, typicalTime,
        workflowId: registeredId,
        registration: {
          state: "unregistered",
          reason: workflow.label,
        },
      });
      continue;
    }
    const { descriptor } = workflow;
    categories.set(descriptor.category, (categories.get(descriptor.category) ?? 0) + counts.runs);
    workflowTotals.push({
      ...counts, ...analytics.workflow(workflowId), needsAttention: counts.failed, typicalTime,
      workflowId: registeredId,
      registration: {
        state: "registered",
        label: descriptor.label,
        code: descriptor.code,
        categoryId: descriptor.category,
      },
    });
  }

  return { categories, unregisteredCategoryRuns, workflowTotals };
}

function reportMetrics({ measured, volumeCounts, volumeSkeleton, totalRuns }: Totals) {
  const sorted = [...measured].sort((a, b) => a.ms - b.ms);
  const longest = sorted.at(-1);
  const median = sorted.length === 0 ? undefined : sorted[Math.floor((sorted.length - 1) / 2)];
  const typicalMedian = activityMedian(measured.map(entry => entry.ms));
  if (volumeCounts.reduce((total, count) => total + count, 0) !== totalRuns) throw new Error("activity-volume-count-mismatch");
  const volume = {
    state: "complete" as const,
    timeZone: volumeSkeleton.timeZone,
    granularity: volumeSkeleton.granularity,
    interval: volumeSkeleton.interval,
    coveredRuns: totalRuns,
    buckets: volumeSkeleton.buckets.map((bucket, index) => ({ ...bucket, runs: volumeCounts[index] })),
  };
  return { longest, median, typicalMedian, volume };
}

export function* foldActivityReport(input: ActivityReportInput, chunked: boolean, createAnalytics: typeof createActivityAnalytics): Generator<void, ActivityReportWire, void> {
  const check = dashboardReadSlice(chunked);
  const { from: start, to: end } = input;
  const volumeSkeleton = buildActivityVolumeBoundarySkeleton({ from: start, to: end }, PACIFIC_TIME_ZONE);
  const people = yield* countPeople(input, check);
  const totals = reportTotals(createAnalytics(), volumeSkeleton);
  for (const row of input.rows) {
    yield* check();
    observeRow(totals, row);
  }
  const { categories, unregisteredCategoryRuns, workflowTotals } = yield* groupWorkflows(input, check, totals);
  yield* check();
  const { longest, median, typicalMedian, volume } = reportMetrics(totals);
  const { totalRuns, terminalRuns, completion, analytics, statuses, outcomes, failures, measured, unmeasured } = totals;
  return ActivityReportWireSchema.parse({
    wireVersion: 1, from: start, to: end,
    generatedAt: input.generatedAt,
    ...input.assistantUsage(),
    totalRuns, terminalRuns,
    inFlightRuns: totalRuns - terminalRuns,
    people, completion,
    outcomeSplit: analytics.outcomeSplit(),
    typicalMedian, volume,
    days: analytics.days(),
    workflows: workflowTotals,
    categories: [
      ...[...categories.entries()].sort(([a], [b]) => a.localeCompare(b))
        .map(([categoryId, runs]) => ({ category: { state: "registered", categoryId }, runs })),
      ...(unregisteredCategoryRuns === 0 ? [] : [{
        category: { state: "unregistered", reason: "the workflows behind these runs are no longer registered" },
        runs: unregisteredCategoryRuns,
      }]),
    ],
    statuses: [...statuses.entries()].sort(([a], [b]) => a.localeCompare(b))
      .map(([status, bucket]) => ({ status, runs: bucket.runs, sample: bucket.sample })),
    outcomes: [...outcomes.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([outcome, runs]) => ({ outcome, runs })),
    failures: [...failures.values()].sort((a, b) => a.workflowId.localeCompare(b.workflowId) || a.code.localeCompare(b.code))
      .map(bucket => ({ ...bucket, sentence: operatorFailureSentence(bucket.code),
        registration: workflowTotals.find(workflow => workflow.workflowId === bucket.workflowId)!.registration })),
    durations: durationSummary(measured, unmeasured, median, longest),
    ledger: input.ledger(),
  });
}

function durationSummary(measured: Totals["measured"], unmeasured: number, median: Totals["measured"][number] | undefined, longest: Totals["measured"][number] | undefined) {
  return {
    measuredRuns: measured.length,
    unmeasuredRuns: unmeasured,
    medianMs: median === undefined
      ? { state: "absent", reason: ACTIVITY_MEDIAN_ABSENT_REASON }
      : { state: "present", value: median.ms },
    longestMs: longest === undefined
      ? { state: "absent", reason: ACTIVITY_MEDIAN_ABSENT_REASON }
      : { state: "present", value: longest.ms, runId: longest.runId },
    totalMs: measured.reduce((total, entry) => total + entry.ms, 0),
  };
}
