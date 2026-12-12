import { z } from "zod";
import { ErrorCodeSchema, RunIdSchema, WorkflowIdSchema } from "../../rules/identity/ids.js";
import { QueueStatusSchema } from "./projection.js";
import {
  ACTIVITY_SAMPLE_LIMIT, ActivityOutcomeSchema, ActivityOutcomeSplitSchema,
  ActivityMedianDurationSchema, ActivityFailureStepSchema, ActivityDayTotalSchema, CategoryIdSchema,
  ActivityWorkflowRegistrationSchema, ActivityCompletionSchema, ActivityTypicalTimeSchema,
} from "./activity-totals.js";

export const ActivityWorkflowTotalSchema = z.strictObject({
  workflowId: WorkflowIdSchema,
  registration: ActivityWorkflowRegistrationSchema,
  runs: z.number().int().nonnegative(),
  completion: ActivityCompletionSchema,
  failed: z.number().int().nonnegative(),
  needsAttention: z.number().int().nonnegative(),
  typicalTime: ActivityTypicalTimeSchema,
  typicalMedian: ActivityMedianDurationSchema,
  outcomes: ActivityOutcomeSplitSchema,
  days: z.array(ActivityDayTotalSchema),
  failedAt: z.array(ActivityFailureStepSchema),
  cancelled: z.number().int().nonnegative(),
  partial: z.number().int().nonnegative(),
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

export const ActivityStatusTotalSchema = z.strictObject({
  status: QueueStatusSchema,
  runs: z.number().int().nonnegative(),
  sample: z.array(RunIdSchema).max(ACTIVITY_SAMPLE_LIMIT),
});

export const ActivityOutcomeTotalSchema = z.strictObject({
  outcome: ActivityOutcomeSchema,
  runs: z.number().int().nonnegative(),
});

export const ActivityFailureTotalSchema = z.strictObject({
  code: ErrorCodeSchema,
  sentence: z.string().min(1),
  workflowId: WorkflowIdSchema,
  registration: ActivityWorkflowRegistrationSchema,
  runs: z.number().int().nonnegative(),
  transient: z.number().int().nonnegative(),
  sample: z.array(RunIdSchema).max(ACTIVITY_SAMPLE_LIMIT),
});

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
