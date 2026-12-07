/** The Activity report wire: a rendering of the ONE run/queue projection over a date range, not a second counting path. */
import { z } from "zod";
import {
  BrowserSystemIdSchema,
  ErrorCodeSchema,
  FingerprintSchema,
  IsoInstantSchema,
  NodeIdSchema,
  NonNegativeIntSchema,
  RunIdSchema,
  WorkflowIdSchema,
} from "../../rules/identity/ids.js";
import { WorkflowCodeSchema } from "../workflow/presentation.js";
import { DashboardWireVersionSchema } from "./primitives.js";
import { QueueStatusSchema, TERMINAL_QUEUE_STATUSES } from "./projection.js";
import { isValidActivityTimeZone } from "../../rules/activity/activity-time-zone.js";
import { ACTIVITY_VOLUME_MAX_YEAR_BUCKETS, ActivityVolumeInstantSchema, chooseActivityVolumeGranularity } from "../../rules/activity/activity-volume.js";
import { RunReceiptResultSchema } from "../trust/evidence.js";
export const ActivitySortDirectionSchema = z.enum(["ascending", "descending"]);
export const ActivityMetricSchema = z.enum(["completed", "outstanding", "failed", "timed"]);
export const ActivitySortColumnSchema = z.enum(["name", "duration"]);

export { ACTIVITY_VOLUME_MAX_YEAR_BUCKETS, ACTIVITY_VOLUME_WEEK_STARTS_ON, ActivityVolumeInstantSchema } from "../../rules/activity/activity-volume.js";

/** How many exemplar run ids an aggregate row may carry; one bound for every sample on this wire, because two caps would be two promises. */
export const ACTIVITY_SAMPLE_LIMIT = 5;

/** The durable terminal outcomes ref workflow-model closes over. */
export const ActivityOutcomeSchema = z.enum([
  "done", "failed", "cancelled", "partial", "superseded", "discarded", "interrupted",
]);

/** Lower median of terminal durations. Absent uses the same sentence as `durations.medianMs`. */
export const ACTIVITY_MEDIAN_ABSENT_REASON = "no terminal run in range carries both a start and an end instant";
export const ActivityOutcomeSplitSchema = z.strictObject({
  done: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  attention: z.number().int().nonnegative(),
});
export type ActivityOutcomeSplit = z.infer<typeof ActivityOutcomeSplitSchema>;
export const ActivityMedianDurationSchema = z.strictObject({
  measuredRuns: z.number().int().nonnegative(),
  medianMs: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: z.number().int().nonnegative() }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
}).superRefine((timing, context) => {
  if ((timing.measuredRuns === 0) !== (timing.medianMs.state === "absent")) {
    context.addIssue({ code: "custom", path: ["medianMs"], message: "a median duration requires measured runs" });
  }
});
export type ActivityMedianDuration = z.infer<typeof ActivityMedianDurationSchema>;

/** The step a run failed at. `nodeId` is only the key; `title` is the Logs panel step title. */
export const ActivityFailureStepSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("known"),
    nodeId: NodeIdSchema,
    title: z.string().min(1),
    runs: z.number().int().positive(),
  }).superRefine((step, context) => {
    if (step.title === step.nodeId || ErrorCodeSchema.safeParse(step.title).success) {
      context.addIssue({ code: "custom", path: ["title"], message: "a failure step title is the readable step name, never its node id or an error code" });
    }
  }),
  z.strictObject({
    state: z.literal("unavailable"),
    reason: z.string().min(1),
    runs: z.number().int().positive(),
  }),
]);
export type ActivityFailureStep = z.infer<typeof ActivityFailureStepSchema>;
export const ActivityDayTotalSchema = z.strictObject({
  day: z.iso.date(),
  runs: z.number().int().nonnegative(),
  outcomes: ActivityOutcomeSplitSchema,
  typicalTime: ActivityMedianDurationSchema,
}).superRefine((day, context) => {
  const covered = day.outcomes.done + day.outcomes.failed + day.outcomes.attention;
  if (covered > day.runs) {
    context.addIssue({ code: "custom", path: ["outcomes"], message: `day ${day.day} outcome split covers ${String(covered)} runs but the day counts ${String(day.runs)}` });
  }
});
export type ActivityDayTotal = z.infer<typeof ActivityDayTotalSchema>;
const CategoryIdSchema = z.string().regex(/^[a-z][a-z0-9-]*$/);

/** A run whose workflow is no longer registered still happened and still counts: the report says the label and category are unavailable, rather than inventing a title. */
export const ActivityWorkflowRegistrationSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("registered"),
    label: z.string().min(1),
        /* The workflow's SHORT CODE — the table's leading token; it sits INSIDE the registered arm because the code is resolved by the same registry lookup as the label. */
    code: WorkflowCodeSchema,
    categoryId: CategoryIdSchema,
  }),
  z.strictObject({ state: z.literal("unregistered"), reason: z.string().min(1) }),
]);

/** The `done` runs, split by what their evidence receipt says, from the same source the queue row's `△ N` chip reads, so the table and the chip cannot disagree. */
export const ActivityCompletionSchema = z.strictObject({
  readBack: z.number().int().nonnegative(),
  warnings: z.number().int().nonnegative(),
  warningsUnknown: z.number().int().nonnegative(),
});
export type ActivityCompletion = z.infer<typeof ActivityCompletionSchema>;

/** How many distinct people the range's runs touched, when authority can prove the axis without exporting an identifier; `present` carries only a COUNT. */
export const ActivityPeopleTotalSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("present"),
    distinct: z.number().int().nonnegative(),
    evidenceRows: z.number().int().nonnegative(),
  }).superRefine((people, context) => {
    if (people.distinct > people.evidenceRows) {
      context.addIssue({
        code: "custom",
        path: ["distinct"],
        message: "distinct people cannot exceed the person-bearing rows with identity evidence",
      });
    }
    if ((people.evidenceRows === 0) !== (people.distinct === 0)) {
      context.addIssue({
        code: "custom",
        path: ["evidenceRows"],
        message: "zero identity-evidence rows and zero distinct people must describe the same present state",
      });
    }
  }),
  z.strictObject({
    state: z.literal("absent"),
    evidenceRows: z.number().int().nonnegative(),
    unavailableRows: z.number().int().nonnegative(),
    reason: z.string().min(1),
  }),
]);
export type ActivityPeopleTotal = z.infer<typeof ActivityPeopleTotalSchema>;

/** Arithmetic mean over measured successful root runs, with explicit measurement coverage. */
export const ActivityTypicalTimeSchema = z.strictObject({
  measure: z.literal("successful-root-run-mean"),
  measuredRuns: z.number().int().nonnegative(),
  unmeasuredRuns: z.number().int().nonnegative(),
  meanMs: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: z.number().nonnegative() }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
}).superRefine((timing, context) => {
  if ((timing.measuredRuns === 0) !== (timing.meanMs.state === "absent"))
    context.addIssue({ code: "custom", path: ["meanMs"], message: "a successful-root mean requires measured runs" });
});

/** One workflow's status cross-tab, outcome split, failure steps, and timing. */
export const ActivityWorkflowTotalSchema = z.strictObject({
  workflowId: WorkflowIdSchema,
  registration: ActivityWorkflowRegistrationSchema,
  runs: z.number().int().nonnegative(),
  completion: ActivityCompletionSchema,
  failed: z.number().int().nonnegative(),
  needsAttention: z.number().int().nonnegative(),
  typicalTime: ActivityTypicalTimeSchema,
  /** Median duration of this workflow's measured terminal runs in the selected period. */
  typicalMedian: ActivityMedianDurationSchema,
  outcomes: ActivityOutcomeSplitSchema,
  days: z.array(ActivityDayTotalSchema),
  failedAt: z.array(ActivityFailureStepSchema),
  cancelled: z.number().int().nonnegative(),
  partial: z.number().int().nonnegative(),
  /** every non-terminal status — what this workflow still has open in range */
  open: z.number().int().nonnegative(),
}).superRefine((workflow, context) => {
  if (workflow.needsAttention !== workflow.failed)
    context.addIssue({ code: "custom", path: ["needsAttention"], message: "needs attention must equal failed runs" });
  if (workflow.typicalTime.measuredRuns + workflow.typicalTime.unmeasuredRuns > workflow.completion.readBack + workflow.completion.warnings + workflow.completion.warningsUnknown)
    context.addIssue({ code: "custom", path: ["typicalTime"], message: "successful-root timing cannot exceed completed runs" });
  const covered = workflow.outcomes.done + workflow.outcomes.failed + workflow.outcomes.attention;
  if (covered > workflow.runs) {
    context.addIssue({ code: "custom", path: ["outcomes"], message: `workflow ${workflow.workflowId} outcome split covers ${String(covered)} runs but counts ${String(workflow.runs)}` });
  }
  const failedAt = workflow.failedAt.reduce((total, step) => total + step.runs, 0);
  if (failedAt !== workflow.failed) {
    context.addIssue({ code: "custom", path: ["failedAt"], message: `workflow ${workflow.workflowId} failure steps count ${String(failedAt)} runs but ${String(workflow.failed)} failed` });
  }
  const seen = new Set<string>();
  let dayRuns = 0;
  let dayMeasured = 0;
  const dayOutcomes = { done: 0, failed: 0, attention: 0 };
  for (const day of workflow.days) {
    if (seen.has(day.day)) {
      context.addIssue({ code: "custom", path: ["days"], message: `workflow ${workflow.workflowId} repeats ${day.day}` });
    }
    seen.add(day.day);
    dayRuns += day.runs;
    dayMeasured += day.typicalTime.measuredRuns;
    dayOutcomes.done += day.outcomes.done;
    dayOutcomes.failed += day.outcomes.failed;
    dayOutcomes.attention += day.outcomes.attention;
  }
  if (dayRuns !== workflow.runs) {
    context.addIssue({ code: "custom", path: ["days"], message: `workflow ${workflow.workflowId} days count ${String(dayRuns)} runs but the row counts ${String(workflow.runs)}` });
  }
  if (dayMeasured !== workflow.typicalMedian.measuredRuns) {
    context.addIssue({ code: "custom", path: ["typicalMedian"], message: `workflow ${workflow.workflowId} day medians cover ${String(dayMeasured)} runs but the row median covers ${String(workflow.typicalMedian.measuredRuns)}` });
  }
  if (dayOutcomes.done !== workflow.outcomes.done || dayOutcomes.failed !== workflow.outcomes.failed || dayOutcomes.attention !== workflow.outcomes.attention) {
    context.addIssue({ code: "custom", path: ["days"], message: `workflow ${workflow.workflowId} days do not sum to its outcome split` });
  }
});
export type ActivityWorkflowTotal = z.infer<typeof ActivityWorkflowTotalSchema>;

export const ActivityCategoryTotalSchema = z.strictObject({
  category: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("registered"), categoryId: CategoryIdSchema }),
    z.strictObject({ state: z.literal("unregistered"), reason: z.string().min(1) }),
  ]),
  runs: z.number().int().nonnegative(),
});

/** One status bucket, with the exemplar runs behind an OPEN one; it carries run IDS and no display names on purpose. */
export const ActivityStatusTotalSchema = z.strictObject({
  status: QueueStatusSchema,
  runs: z.number().int().nonnegative(),
  sample: z.array(RunIdSchema).max(ACTIVITY_SAMPLE_LIMIT),
});

function validateActivityStatusSamples(statuses: readonly z.infer<typeof ActivityStatusTotalSchema>[], context: z.RefinementCtx): void {
  for (const entry of statuses) {
    const terminal = TERMINAL_QUEUE_STATUSES.has(entry.status);
    const expected = terminal ? 0 : Math.min(entry.runs, ACTIVITY_SAMPLE_LIMIT);
    if (entry.sample.length !== expected) {
      context.addIssue({
        code: "custom",
        path: ["statuses"],
        message: terminal
          ? `terminal status ${entry.status} carries ${String(entry.sample.length)} sampled runs; the Who sample is for open work only`
          : `open status ${entry.status} counts ${String(entry.runs)} runs but samples ${String(entry.sample.length)}`,
      });
    }
  }
}

export const ActivityOutcomeTotalSchema = z.strictObject({
  outcome: ActivityOutcomeSchema,
  runs: z.number().int().nonnegative(),
});

/** Failures grouped by workflow and recorded code, with the catalog operator sentence. */
export const ActivityFailureTotalSchema = z.strictObject({
  code: ErrorCodeSchema,
  sentence: z.string().min(1),
  workflowId: WorkflowIdSchema,
  registration: ActivityWorkflowRegistrationSchema,
  runs: z.number().int().nonnegative(),
  transient: z.number().int().nonnegative(),
  sample: z.array(RunIdSchema).max(ACTIVITY_SAMPLE_LIMIT),
});

/** Duration statistics over exactly the runs that HAVE a duration; every quantile is present-or-absent with a reason, never a zero that reads as "instant". */
export const ActivityDurationsSchema = z.strictObject({
  measuredRuns: z.number().int().nonnegative(),
  unmeasuredRuns: z.number().int().nonnegative(),
  medianMs: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: z.number().int().nonnegative() }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
  longestMs: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: z.number().int().nonnegative(), runId: RunIdSchema }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
  totalMs: z.number().int().nonnegative(),
});

/** ONE system's row of the write-ledger block — what was actually FILED; `entries` partitions into `prod` + `test` and the refinement refuses any other reading. */
export const ActivityLedgerSystemTotalSchema = z.strictObject({
  system: BrowserSystemIdSchema,
  entries: z.number().int().positive(),
  prod: z.number().int().nonnegative(),
  test: z.number().int().nonnegative(),
}).superRefine((row, context) => {
  if (row.prod + row.test !== row.entries) {
    context.addIssue({
      code: "custom",
      path: ["entries"],
      message: `ledger system ${row.system} counts ${String(row.entries)} entries but splits into `
        + `${String(row.prod)} production and ${String(row.test)} test`,
    });
  }
});
export type ActivityLedgerSystemTotal = z.infer<typeof ActivityLedgerSystemTotalSchema>;

/** Confirmed operations use retained evidence and may outlive the run/queue projection. */
export const ActivityLedgerBlockSchema = z.strictObject({
  /** highest entry count first; ties by system id, so the order is total */
  systems: z.array(ActivityLedgerSystemTotalSchema),
});
export type ActivityLedgerBlock = z.infer<typeof ActivityLedgerBlockSchema>;

const AssistantUnrecordedCountSchema = z.strictObject({ state: z.literal("unavailable"), reason: z.literal("not-recorded") });
export const ActivityAssistantUsageSchema = z.strictObject({
  assistantMessages: z.strictObject({
    state: z.literal("retained-history"),
    days: z.array(z.strictObject({ day: z.iso.date(), count: z.number().int().nonnegative() })).min(1),
  }),
  assistantTools: AssistantUnrecordedCountSchema,
  assistantActions: z.strictObject({
    state: z.literal("retained-history"),
    days: z.array(z.strictObject({ day: z.iso.date(), proposed: z.number().int().nonnegative() })).min(1),
    approved: AssistantUnrecordedCountSchema,
  }),
});
export type ActivityAssistantUsage = z.infer<typeof ActivityAssistantUsageSchema>;

export const ActivityVolumeGranularitySchema = z.enum([
  "hourly", "daily", "weekly", "monthly", "yearly",
]);
export type ActivityVolumeGranularity = z.infer<typeof ActivityVolumeGranularitySchema>;

export const ActivityTimeZoneSchema = z.string().min(1).refine(isValidActivityTimeZone, "must be a valid IANA time zone");
const ActivityVolumeIntervalSchema = z.strictObject({
  start: ActivityVolumeInstantSchema,
  endExclusive: ActivityVolumeInstantSchema,
});
const ActivityVolumeBucketSchema = z.strictObject({
  start: ActivityVolumeInstantSchema,
  endExclusive: ActivityVolumeInstantSchema,
  runs: z.number().int().nonnegative(),
});

export const ActivityVolumeSchema = z.strictObject({
  state: z.literal("complete"),
  timeZone: ActivityTimeZoneSchema,
  granularity: ActivityVolumeGranularitySchema,
  interval: ActivityVolumeIntervalSchema,
  coveredRuns: z.number().int().nonnegative(),
  buckets: z.array(ActivityVolumeBucketSchema).min(1).max(ACTIVITY_VOLUME_MAX_YEAR_BUCKETS),
}).superRefine(function validateActivityVolume(volume, context) {
  const intervalStart = Date.parse(volume.interval.start);
  const intervalEnd = Date.parse(volume.interval.endExclusive);
  if (intervalStart >= intervalEnd) {
    context.addIssue({ code: "custom", path: ["interval"], message: "volume interval must have positive duration" });
  }

  let expectedStart = intervalStart;
  let bucketTotal = 0;
  for (const [index, bucket] of volume.buckets.entries()) {
    const start = Date.parse(bucket.start);
    const end = Date.parse(bucket.endExclusive);
    if (start >= end) {
      context.addIssue({ code: "custom", path: ["buckets", index], message: "bucket interval must have positive duration" });
    }
    if (start !== expectedStart) {
      context.addIssue({ code: "custom", path: ["buckets", index, "start"], message: "buckets must be ordered, contiguous, and clipped to the overall interval" });
    }
    if (start < intervalStart || end > intervalEnd) {
      context.addIssue({ code: "custom", path: ["buckets", index], message: "bucket interval must be contained by the overall interval" });
    }
    expectedStart = end;
    bucketTotal += bucket.runs;
  }
  if (expectedStart !== intervalEnd) {
    context.addIssue({ code: "custom", path: ["buckets"], message: "buckets must cover the overall interval without gaps or overlap" });
  }
  if (bucketTotal !== volume.coveredRuns) {
    context.addIssue({ code: "custom", path: ["coveredRuns"], message: `bucket counts sum to ${String(bucketTotal)} but volume covers ${String(volume.coveredRuns)} runs` });
  }
});
export type ActivityVolume = z.infer<typeof ActivityVolumeSchema>;

export const ActivityReportWireSchema = z.strictObject({
  wireVersion: DashboardWireVersionSchema,
  from: z.iso.date(),
  to: z.iso.date(),
  generatedAt: IsoInstantSchema,
  ...ActivityAssistantUsageSchema.shape,
    /* Top-level runs in range — delegated members are contained in their operation exactly as they are in the Queue Panel, applied once, in the projection. */
  totalRuns: z.number().int().nonnegative(),
  terminalRuns: z.number().int().nonnegative(),
  inFlightRuns: z.number().int().nonnegative(),
  people: ActivityPeopleTotalSchema,
    /* The whole-report split of the `done` status, summed in the same pass, so the headline tile and the per-workflow table read ONE number. */
  completion: ActivityCompletionSchema,
  /** Done, failed, and attention for the selected period. Cancelled and still-open runs stay outside it. */
  outcomeSplit: ActivityOutcomeSplitSchema,
  /** Median duration of every measured terminal run in the selected period. Same samples as `durations.medianMs`. */
  typicalMedian: ActivityMedianDurationSchema,
  days: z.array(ActivityDayTotalSchema),
  /** New summary-backed report series; absent only on legacy in-memory projection compatibility paths. */
  volume: ActivityVolumeSchema.optional(),
  workflows: z.array(ActivityWorkflowTotalSchema),
  categories: z.array(ActivityCategoryTotalSchema),
  statuses: z.array(ActivityStatusTotalSchema),
  outcomes: z.array(ActivityOutcomeTotalSchema),
  failures: z.array(ActivityFailureTotalSchema),
  durations: ActivityDurationsSchema,
    /* The one block that is NOT this projection's; nothing reconciles it against a run total, on purpose. */
  ledger: ActivityLedgerBlockSchema,
}).superRefine((report, context) => {
  if (report.from > report.to) {
    context.addIssue({ code: "custom", path: ["from"], message: "an activity range starts on or before it ends" });
  }
  const firstDay = Date.parse(report.from), dayCount = (Date.parse(report.to) - firstDay) / 86_400_000 + 1;
  for (const field of ["assistantMessages", "assistantActions"] as const) {
    const days = report[field].days;
    if (days.length !== dayCount || days.some((row, index) => Date.parse(row.day) !== firstDay + index * 86_400_000)) {
      context.addIssue({ code: "custom", path: [field, "days"], message: "assistant usage days must cover the selected report dates in order" });
    }
  }
  if (report.volume !== undefined && report.volume.coveredRuns !== report.totalRuns) {
    context.addIssue({
      code: "custom",
      path: ["volume", "coveredRuns"],
      message: `volume covers ${String(report.volume.coveredRuns)} runs but the report counts ${String(report.totalRuns)}`,
    });
  }
  if (report.volume !== undefined) {
    const expectedGranularity = chooseActivityVolumeGranularity({ from: report.from, to: report.to }).kind;
    if (report.volume.granularity !== expectedGranularity) {
      context.addIssue({
        code: "custom",
        path: ["volume", "granularity"],
        message: `volume uses ${report.volume.granularity} buckets but this range requires ${expectedGranularity}`,
      });
    }
  }
  const summed = report.statuses.reduce((total, entry) => total + entry.runs, 0);
  if (summed !== report.totalRuns) {
    context.addIssue({
      code: "custom",
      path: ["statuses"],
      message: `status totals sum to ${String(summed)} but the report counts ${String(report.totalRuns)} runs`,
    });
  }
  const openStatusRuns = report.statuses
    .filter((entry) => !TERMINAL_QUEUE_STATUSES.has(entry.status))
    .reduce((total, entry) => total + entry.runs, 0);
  const statusRuns = (status: z.infer<typeof QueueStatusSchema>): number =>
    report.statuses.find((entry) => entry.status === status)?.runs ?? 0;
  // Queue uses "blocked" for both parked writes and terminal interruptions.
  const interruptedRuns = report.outcomes
    .filter((entry) => entry.outcome === "interrupted")
    .reduce((total, entry) => total + entry.runs, 0);
  if (report.terminalRuns + report.inFlightRuns !== report.totalRuns) {
    context.addIssue({
      code: "custom",
      path: ["terminalRuns"],
      message: "terminal and in-flight runs must partition the range's runs",
    });
  }
  if (interruptedRuns > statusRuns("blocked")) {
    context.addIssue({ code: "custom", path: ["outcomes"], message: "interrupted runs must have blocked status" });
  }
  if (report.inFlightRuns !== openStatusRuns - interruptedRuns) {
    context.addIssue({ code: "custom", path: ["inFlightRuns"], message: "in-flight runs must match open status totals after excluding interruptions" });
  }
  if (report.durations.measuredRuns + report.durations.unmeasuredRuns !== report.terminalRuns) {
    context.addIssue({
      code: "custom",
      path: ["durations"],
      message: "measured and unmeasured durations must partition the terminal runs",
    });
  }

    /* The workflow rows are a CROSS-TAB of two axes this payload also reports on their own, so every disagreement below is refused rather than reconciled. */
  const completed = (completion: ActivityCompletion): number =>
    completion.readBack + completion.warnings + completion.warningsUnknown;

  if (completed(report.completion) !== statusRuns("done")) {
    context.addIssue({
      code: "custom",
      path: ["completion"],
      message: `the completion split covers ${String(completed(report.completion))} runs but ${String(statusRuns("done"))} settled done`,
    });
  }

  const rowTotals = {
    runs: 0, readBack: 0, warnings: 0, warningsUnknown: 0, failed: 0, cancelled: 0, partial: 0, open: 0,
  };
  for (const workflow of report.workflows) {
    const parts = completed(workflow.completion)
      + workflow.failed + workflow.cancelled + workflow.partial + workflow.open;
    if (parts !== workflow.runs) {
      context.addIssue({
        code: "custom",
        path: ["workflows"],
        message: `workflow ${workflow.workflowId} splits into ${String(parts)} runs but counts ${String(workflow.runs)}`,
      });
    }
    rowTotals.runs += workflow.runs;
    rowTotals.readBack += workflow.completion.readBack;
    rowTotals.warnings += workflow.completion.warnings;
    rowTotals.warningsUnknown += workflow.completion.warningsUnknown;
    rowTotals.failed += workflow.failed;
    rowTotals.cancelled += workflow.cancelled;
    rowTotals.partial += workflow.partial;
    rowTotals.open += workflow.open;
  }
  const crossTab: readonly [keyof typeof rowTotals, number, string][] = [
    ["runs", report.totalRuns, "the range's runs"],
    ["readBack", report.completion.readBack, "the report's read-back total"],
    ["warnings", report.completion.warnings, "the report's warned total"],
    ["warningsUnknown", report.completion.warningsUnknown, "the report's unread-warning total"],
    ["failed", statusRuns("failed"), "the failed status total"],
    ["cancelled", statusRuns("cancelled"), "the cancelled status total"],
    ["partial", statusRuns("partial"), "the partial status total"],
    ["open", openStatusRuns, "the non-terminal status totals"],
  ];
  for (const [key, expected, what] of crossTab) {
    if (rowTotals[key] !== expected) {
      context.addIssue({
        code: "custom",
        path: ["workflows"],
        message: `workflow rows sum to ${String(rowTotals[key])} ${key} but ${what} says ${String(expected)}`,
      });
    }
  }

    /* The category axis is the workflow axis grouped by the registry fact on each registered row; every workflow row lands in exactly one registered category or in the one unregistered arm. */
  const categoryTotals = new Map<string, number>();
  for (const entry of report.categories) {
    const key = entry.category.state === "registered" ? entry.category.categoryId : "@unregistered";
    if (categoryTotals.has(key)) {
      context.addIssue({
        code: "custom",
        path: ["categories"],
        message: `${key === "@unregistered" ? "the unregistered category" : `category ${key}`} appears more than once`,
      });
      continue;
    }
    categoryTotals.set(key, entry.runs);
  }
  const categoryRunsFromWorkflows = new Map<string, number>();
  for (const workflow of report.workflows) {
    const key = workflow.registration.state === "registered"
      ? workflow.registration.categoryId
      : "@unregistered";
    categoryRunsFromWorkflows.set(key, (categoryRunsFromWorkflows.get(key) ?? 0) + workflow.runs);
  }
  for (const [key, expected] of categoryRunsFromWorkflows) {
    const actual = categoryTotals.get(key);
    if (actual !== expected) {
      const label = key === "@unregistered" ? "the unregistered category" : `category ${key}`;
      context.addIssue({
        code: "custom",
        path: ["categories"],
        message: actual === undefined
          ? `${label} is absent but its workflow rows count ${String(expected)} runs`
          : `${label} counts ${String(actual)} runs but its workflow rows count ${String(expected)}`,
      });
    }
  }
  for (const [key, actual] of categoryTotals) {
    if (categoryRunsFromWorkflows.has(key) || actual === 0) continue;
    const label = key === "@unregistered" ? "the unregistered category" : `category ${key}`;
    context.addIssue({
      code: "custom",
      path: ["categories"],
      message: `${label} counts ${String(actual)} runs but no workflow row belongs to it`,
    });
  }
  const categoryRuns = report.categories.reduce((total, entry) => total + entry.runs, 0);
  if (categoryRuns !== report.totalRuns) {
    context.addIssue({
      code: "custom",
      path: ["categories"],
      message: `category totals sum to ${String(categoryRuns)} but the report counts ${String(report.totalRuns)} runs`,
    });
  }

  validateActivityStatusSamples(report.statuses, context);
  for (const day of report.days) {
    if (day.day < report.from || day.day > report.to) {
      context.addIssue({ code: "custom", path: ["days"], message: `day ${day.day} falls outside the reported range` });
    }
  }

  const sameMedian = (
    left: ActivityMedianDuration["medianMs"],
    right: ActivityMedianDuration["medianMs"],
  ): boolean => left.state === right.state && (left.state === "absent" ? right.state === "absent" && left.reason === right.reason : right.state === "present" && left.value === right.value);
  if (report.typicalMedian.measuredRuns !== report.durations.measuredRuns || !sameMedian(report.typicalMedian.medianMs, report.durations.medianMs)) {
    context.addIssue({ code: "custom", path: ["typicalMedian"], message: "the period median must describe the same terminal durations as durations.medianMs" });
  }
  const splitOf = (rows: readonly ActivityOutcomeSplit[]) => rows.reduce((total, row) => ({
    done: total.done + row.done, failed: total.failed + row.failed, attention: total.attention + row.attention,
  }), { done: 0, failed: 0, attention: 0 });
  const sameSplit = (left: ActivityOutcomeSplit, right: ActivityOutcomeSplit): boolean =>
    left.done === right.done && left.failed === right.failed && left.attention === right.attention;
  const workflowSplit = splitOf(report.workflows.map(workflow => workflow.outcomes));
  const daySplit = splitOf(report.days.map(day => day.outcomes));
  if (!sameSplit(workflowSplit, report.outcomeSplit) || !sameSplit(daySplit, report.outcomeSplit)) {
    context.addIssue({ code: "custom", path: ["outcomeSplit"], message: "the period outcome split must equal the workflow rows and the days" });
  }
  const dayRuns = report.days.reduce((total, day) => total + day.runs, 0);
  if (dayRuns !== report.totalRuns) {
    context.addIssue({ code: "custom", path: ["days"], message: `days count ${String(dayRuns)} runs but the report counts ${String(report.totalRuns)}` });
  }
  const dayMeasured = report.days.reduce((total, day) => total + day.typicalTime.measuredRuns, 0);
  const workflowMeasured = report.workflows.reduce((total, workflow) => total + workflow.typicalMedian.measuredRuns, 0);
  if (dayMeasured !== report.typicalMedian.measuredRuns || workflowMeasured !== report.typicalMedian.measuredRuns) {
    context.addIssue({ code: "custom", path: ["typicalMedian"], message: "day and workflow medians must cover the period's measured terminal runs" });
  }
  const fromWorkflows = new Map<string, { runs: number; done: number; failed: number; attention: number; measured: number }>();
  for (const workflow of report.workflows) {
    for (const day of workflow.days) {
      const bucket = fromWorkflows.get(day.day) ?? { runs: 0, done: 0, failed: 0, attention: 0, measured: 0 };
      bucket.runs += day.runs;
      bucket.done += day.outcomes.done;
      bucket.failed += day.outcomes.failed;
      bucket.attention += day.outcomes.attention;
      bucket.measured += day.typicalTime.measuredRuns;
      fromWorkflows.set(day.day, bucket);
    }
  }
  for (const day of report.days) {
    const actual = fromWorkflows.get(day.day);
    if (actual === undefined || actual.runs !== day.runs || actual.measured !== day.typicalTime.measuredRuns
      || actual.done !== day.outcomes.done || actual.failed !== day.outcomes.failed || actual.attention !== day.outcomes.attention) {
      context.addIssue({ code: "custom", path: ["days"], message: `day ${day.day} does not match the workflow rows for that day` });
    }
  }
  for (const day of fromWorkflows.keys()) {
    if (!report.days.some(entry => entry.day === day)) {
      context.addIssue({ code: "custom", path: ["workflows"], message: `workflow rows include ${day}, which the report days omit` });
    }
  }
});
export type ActivityReportWire = z.infer<typeof ActivityReportWireSchema>;

export const ActivitySnapshotTokenSchema = z.string().regex(/^as1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u).max(4096);
export const ActivitySnapshotIdentitySchema = z.strictObject({
  from: z.iso.date(), to: z.iso.date(), generatedAt: IsoInstantSchema, expiresAt: IsoInstantSchema,
  sourceIdentity: FingerprintSchema, authorityGeneration: NonNegativeIntSchema, reportDigest: FingerprintSchema,
});
export const ActivityReportSelectionSchema = ActivityReportWireSchema.safeExtend({
  volume: ActivityVolumeSchema,
  snapshot: ActivitySnapshotIdentitySchema.safeExtend({token:ActivitySnapshotTokenSchema}),
}).superRefine((report, context) => {
  if (report.from !== report.snapshot.from || report.to !== report.snapshot.to || report.generatedAt !== report.snapshot.generatedAt)
    context.addIssue({code:"custom",message:"Activity report must belong to its exact snapshot"});
});
export type ActivityReportSelection = z.infer<typeof ActivityReportSelectionSchema>;

export const ActivityPopulationRangeSchema = z.strictObject({ from: z.iso.date(), to: z.iso.date() }).refine(range => range.from <= range.to);
export const ActivityPopulationRunSchema = z.strictObject({
  runId: RunIdSchema, workflowId: z.string().min(1), title: z.string().min(1), attempt: z.number().int().positive(),
  parentRunId: RunIdSchema.nullable(), shape: z.enum(["single", "preview", "operation"]),
  day: z.iso.date(), status: QueueStatusSchema, terminal: z.boolean(), durationMs: z.number().nonnegative().nullable(),
  readback: z.boolean().nullable(), receiptResult: RunReceiptResultSchema.nullable(), warningCount: z.number().int().nonnegative().nullable(),
});
export const ActivitySuccessfulTimingSchema = z.strictObject({ workflowId: z.string().min(1), totalMs: z.number().nonnegative().nullable(), measured: z.number().int().nonnegative(), unmeasured: z.number().int().nonnegative() });
export const ActivityPopulationTokenSchema = z.string().regex(/^ap1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u).max(4096);
export const ActivityPopulationIdentitySchema = ActivitySnapshotIdentitySchema.extend({ reportToken: ActivitySnapshotTokenSchema, populationDigest: FingerprintSchema });
export const ActivityPopulationSelectionSchema = z.strictObject({
  report: ActivityReportSelectionSchema, population: z.array(ActivityPopulationRunSchema), successfulTiming: z.array(ActivitySuccessfulTimingSchema),
  snapshot: ActivityPopulationIdentitySchema.extend({ token: ActivityPopulationTokenSchema }),
}).superRefine((selection, context) => {
  const { token, ...reportIdentity } = selection.report.snapshot;
  if (token !== selection.snapshot.reportToken || Object.entries(reportIdentity).some(([key, value]) => selection.snapshot[key as keyof typeof reportIdentity] !== value))
    context.addIssue({ code: "custom", message: "Analytics population must belong to its exact report snapshot" });
  if (selection.population.length !== selection.report.totalRuns || new Set(selection.population.map(row => row.runId)).size !== selection.population.length)
    context.addIssue({ code: "custom", message: "Analytics population must contain every selected run exactly once" });
});
export const ActivityPopulationBrowseSchema = z.strictObject({
  metric: ActivityMetricSchema, workflow: z.string().min(1).optional(),
  query: z.string().optional(), sort: z.strictObject({ column: ActivitySortColumnSchema, direction: ActivitySortDirectionSchema }).optional(),
  page: z.number().int().nonnegative(), run: RunIdSchema.optional(),
});
export const ActivityPopulationBrowseResultSchema = z.strictObject({
  identity: z.strictObject({ from: z.iso.date(), to: z.iso.date(), token: ActivityPopulationTokenSchema, browse: ActivityPopulationBrowseSchema, digest: FingerprintSchema }),
  total: z.number().int().nonnegative(), totalMatches: z.number().int().nonnegative(), start: z.number().int().nonnegative(),
  rows: z.array(ActivityPopulationRunSchema), run: ActivityPopulationRunSchema.nullable(),
});
export const ActivityPopulationSelectedRequestSchema = ActivityPopulationRangeSchema.safeExtend({
  snapshot: ActivityPopulationTokenSchema, browse: ActivityPopulationBrowseSchema.optional(),
});
export const ActivityPopulationSelectedReadSchema = z.strictObject({ selection: ActivityPopulationSelectionSchema, browse: ActivityPopulationBrowseResultSchema.nullable() });
export const ActivityPopulationExportSchema = z.strictObject({ selection: ActivityPopulationSelectionSchema, filename: z.string(), mediaType: z.literal("text/csv; charset=utf-8"), csv: z.string() });

export type ActivityPopulationRange = z.infer<typeof ActivityPopulationRangeSchema>;
export type ActivityPopulationRun = z.infer<typeof ActivityPopulationRunSchema>;
export type ActivityPopulationSelection = z.infer<typeof ActivityPopulationSelectionSchema>;
export type ActivityPopulationBrowse = z.infer<typeof ActivityPopulationBrowseSchema>;
export type ActivityPopulationBrowseResult = z.infer<typeof ActivityPopulationBrowseResultSchema>;
export type ActivityPopulationSelectedRead = z.infer<typeof ActivityPopulationSelectedReadSchema>;
export type ActivityPopulationExport = z.infer<typeof ActivityPopulationExportSchema>;
export type ActivitySuccessfulTiming = z.infer<typeof ActivitySuccessfulTimingSchema>;
