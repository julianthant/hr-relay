import type { z } from "zod";
import { type QueueStatusSchema, TERMINAL_QUEUE_STATUSES } from "./projection.js";
import { chooseActivityVolumeGranularity } from "../../rules/activity/activity-volume.js";
import type { ActivityCompletion, ActivityReportWire } from "./activity.js";

function statusRuns(report: ActivityReportWire, status: z.infer<typeof QueueStatusSchema>): number {
  return report.statuses.find(entry => entry.status === status)?.runs ?? 0;
}

function completed(completion: ActivityCompletion): number {
  return completion.readBack + completion.warnings + completion.warningsUnknown;
}

export function validateRange(report: ActivityReportWire, context: z.RefinementCtx): void {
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
}

export function validateRunTotals(report: ActivityReportWire, context: z.RefinementCtx): number {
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
  if (interruptedRuns !== statusRuns(report, "interrupted")) {
    context.addIssue({ code: "custom", path: ["outcomes"], message: "interrupted runs must have interrupted status" });
  }
  if (report.inFlightRuns !== openStatusRuns) {
    context.addIssue({ code: "custom", path: ["inFlightRuns"], message: "in-flight runs must match open status totals" });
  }
  if (report.durations.measuredRuns + report.durations.unmeasuredRuns !== report.terminalRuns) {
    context.addIssue({
      code: "custom",
      path: ["durations"],
      message: "measured and unmeasured durations must partition the terminal runs",
    });
  }
  return openStatusRuns;
}

export function validateCompletion(report: ActivityReportWire, context: z.RefinementCtx): void {
  if (completed(report.completion) !== statusRuns(report, "done")) {
    context.addIssue({
      code: "custom",
      path: ["completion"],
      message: `the completion split covers ${String(completed(report.completion))} runs but ${String(statusRuns(report, "done"))} settled done`,
    });
  }
}

export function validateWorkflowTotals(report: ActivityReportWire, context: z.RefinementCtx, openStatusRuns: number): void {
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
    ["failed", statusRuns(report, "failed"), "the failed status total"],
    ["cancelled", statusRuns(report, "cancelled"), "the cancelled status total"],
    ["partial", statusRuns(report, "partial"), "the partial status total"],
    ["open", openStatusRuns + statusRuns(report, "interrupted"), "the non-terminal and interrupted status totals"],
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
}
