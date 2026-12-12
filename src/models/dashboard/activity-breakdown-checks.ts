import type { z } from "zod";
import { TERMINAL_QUEUE_STATUSES } from "./projection.js";
import { ACTIVITY_SAMPLE_LIMIT, type ActivityOutcomeSplit, type ActivityMedianDuration } from "./activity-totals.js";
import type { ActivityStatusTotalSchema } from "./activity-workflows.js";
import type { ActivityReportWire } from "./activity.js";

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

function categoryCounts(report: ActivityReportWire, context: z.RefinementCtx): Map<string, number> {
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
  return categoryTotals;
}

export function validateCategories(report: ActivityReportWire, context: z.RefinementCtx): void {
  const categoryTotals = categoryCounts(report, context);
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
}

export function validateDays(report: ActivityReportWire, context: z.RefinementCtx): void {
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
}

export function validateWorkflowDays(report: ActivityReportWire, context: z.RefinementCtx): void {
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
}
