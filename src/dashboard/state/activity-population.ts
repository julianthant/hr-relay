import type { ActivityPopulationRun, ActivityPopulationSelection } from "../../models/dashboard/activity.js";
import { activityWorkflowLabel } from "../../rules/activity/activity-stats.js";
import { ERROR_CATALOG } from "../../models/failures/error-catalog.js";
import type { ActivityRunRecord } from "../surfaces/activity/activity-drilldown-model.js";
import type { ActivitySummary } from "../surfaces/activity/activity-view-model.js";
import type { AnalyticsData } from "../surfaces/activity/analytics-model.js";

type ActivityDurations = ActivityPopulationSelection["report"]["durations"];
type ActivityReportDuration = ActivityDurations["medianMs"] | ActivityDurations["longestMs"];

const outstanding = new Set(["queued", "running", "cancelling", "blocked", "awaiting-approval", "interrupted"]);

function presentSeconds(duration: ActivityReportDuration): number | null {
  return duration.state === "present" ? duration.value / 1000 : null;
}

export function runRecord(row: ActivityPopulationRun, selection: ActivityPopulationSelection): ActivityRunRecord {
  const registration = selection.report.workflows.find(workflow => workflow.workflowId === row.workflowId)?.registration;
  return { id: row.runId, displayId: row.runId, subject: row.title, day: row.day, workflowId: row.workflowId,
    workflowLabel: activityWorkflowLabel(registration),
    status: row.status === "done" ? "completed" : row.status,
    seconds: row.durationMs === null ? null : row.durationMs / 1000, attempt: row.attempt, readback: row.readback };
}

function projectAnalytics(selection: ActivityPopulationSelection): AnalyticsData {
  const { report } = selection;
  return {
    running: report.inFlightRuns,
    typicalSeconds: presentSeconds(report.typicalMedian.medianMs),
    workflows: report.workflows.map(workflow => ({
      id: workflow.workflowId, label: activityWorkflowLabel(workflow.registration), ...workflow.outcomes,
      typicalSeconds: presentSeconds(workflow.typicalMedian.medianMs),
      failedAt: workflow.failedAt.map(step => ({ label: step.state === "known" ? step.title : "Step not recorded", runs: step.runs })),
      days: workflow.days.map(day => ({ date: day.day, ...day.outcomes, seconds: presentSeconds(day.typicalTime.medianMs) })),
    })),
    assistant: { messages: report.assistantMessages.days.map(row => ({ date: row.day, count: row.count })), actions: report.assistantActions.days.map(row => ({ date: row.day, proposed: row.proposed })) },
  };
}

export function projectActivityPopulation(selection: ActivityPopulationSelection): ActivitySummary {
  const { report, population } = selection;
  const completed = population.filter(row => row.status === "done");
  const count = (matches: (row: ActivityPopulationRun) => boolean) => population.filter(matches).length;
  const workflows = report.workflows.map(workflow => {
    const timing = selection.successfulTiming.find(row => row.workflowId === workflow.workflowId);
    if (timing === undefined) throw new Error(ERROR_CATALOG.ACTIVITY_POPULATION_SOURCE_MISMATCH.text);
    return { id: workflow.workflowId, label: activityWorkflowLabel(workflow.registration),
      completed: count(row => row.workflowId === workflow.workflowId && row.status === "done"),
      outstanding: count(row => row.workflowId === workflow.workflowId && outstanding.has(row.status)),
      failed: workflow.failed, total: workflow.runs,
      successfulTiming: { totalSeconds: timing.totalMs === null ? null : timing.totalMs / 1000, measured: timing.measured, unmeasured: timing.unmeasured } };
  });
  const knownReadback = completed.every(row => row.readback !== null);
  const failures = new Map<string, number>();
  for (const row of report.failures) failures.set(row.code, (failures.get(row.code) ?? 0) + row.runs);
  return { runs: population.map(row => runRecord(row, selection)), range: { from: report.from, to: report.to }, timeZone: report.volume.timeZone,
    total: population.length, completed: completed.length, outstanding: count(row => outstanding.has(row.status)),
    running: count(row => row.status === "running" || row.status === "cancelling"),
    waiting: count(row => ["queued", "blocked", "awaiting-approval"].includes(row.status)),
    failed: count(row => row.status === "failed"), terminal: report.terminalRuns,
    duration: { medianSeconds: presentSeconds(report.durations.medianMs),
      longestSeconds: presentSeconds(report.durations.longestMs),
      totalSeconds: report.durations.measuredRuns === 0 && report.durations.unmeasuredRuns > 0 ? null : report.durations.totalMs / 1000, measured: report.durations.measuredRuns, unmeasured: report.durations.unmeasuredRuns },
    failures: [...failures].map(([label, runs]) => ({ label, runs })),
    evidence: { verified: knownReadback ? completed.filter(row => row.readback === true).length : null, unread: knownReadback ? completed.filter(row => row.readback === false).length : null },
    workflows, durationWorkflows: workflows.map(row => ({ ...row, completed: row.successfulTiming.measured + row.successfulTiming.unmeasured })),
    transactions: report.ledger.systems.flatMap(row => ([{ id: `${row.system}:prod`, label: row.system, count: row.prod, environment: "production" as const }, { id: `${row.system}:test`, label: row.system, count: row.test, environment: "test" as const }])),
    volume: report.volume, analytics: projectAnalytics(selection) };
}
