import type { ActivityPopulationRun, ActivityPopulationSelection } from "../../models/dashboard/activity.js";
import { activityWorkflowLabel } from "../../rules/activity/activity-stats.js";
import { ERROR_CATALOG } from "../../models/failures/error-catalog.js";
import type { ActivityRunRecord } from "../surfaces/activity/activity-drilldown-model.js";
import type { ActivitySummary } from "../surfaces/activity/activity-view-model.js";
import { bucketTimes, type AnalyticsData } from "../surfaces/activity/analytics-model.js";

type ActivityDurations = ActivityPopulationSelection["report"]["durations"];
type ActivityReportDuration = ActivityDurations["medianMs"] | ActivityDurations["longestMs"];

const outstanding = new Set(["queued", "running", "cancelling", "blocked", "awaiting-approval", "interrupted"]);

function secondsOrNull(ms: number | null): number | null {
  return ms === null ? null : ms / 1000;
}

function presentSeconds(duration: ActivityReportDuration): number | null {
  return secondsOrNull(duration.state === "present" ? duration.value : null);
}

export function runRecord(row: ActivityPopulationRun, selection: ActivityPopulationSelection): ActivityRunRecord {
  const registration = selection.report.workflows.find(workflow => workflow.workflowId === row.workflowId)?.registration;
  return { id: row.runId, displayId: row.runId, subject: row.title, day: row.day, workflowId: row.workflowId,
    workflowLabel: activityWorkflowLabel(registration),
    status: row.status === "done" ? "completed" : row.status,
    seconds: secondsOrNull(row.durationMs), attempt: row.attempt, readback: row.readback };
}

function projectAnalytics(selection: ActivityPopulationSelection): AnalyticsData {
  const { report } = selection;
  return {
    running: report.inFlightRuns,
    typicalSeconds: presentSeconds(report.typicalMedian.medianMs),
    bucketTimes: bucketTimes(report, selection.population),
    workflows: report.workflows.map(workflow => ({
      id: workflow.workflowId, label: activityWorkflowLabel(workflow.registration), ...workflow.outcomes,
      typicalSeconds: presentSeconds(workflow.typicalMedian.medianMs),
      failedAt: workflow.failedAt.map(step => ({ label: step.state === "known" ? step.title : "Step not recorded", runs: step.runs })),
      days: workflow.days.map(day => ({ date: day.day, ...day.outcomes, seconds: presentSeconds(day.typicalTime.medianMs) })),
    })),
    assistant: projectAssistantUsage(report),
  };
}

export function projectAssistantUsage(report: ActivityPopulationSelection["report"]): AnalyticsData["assistant"] {
  return {
    messages: report.assistantMessages.days.map(row => ({ date: row.day, count: row.count })),
    actions: report.assistantActions.days.map(row => ({ date: row.day, proposed: row.proposed })),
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
      successfulTiming: { totalSeconds: secondsOrNull(timing.totalMs), measured: timing.measured, unmeasured: timing.unmeasured } };
  });
  const knownReadback = completed.every(row => row.readback !== null);
  const readbacks = (value: boolean) => knownReadback ? completed.filter(row => row.readback === value).length : null;
  const failures = new Map<string, number>();
  for (const row of report.failures) failures.set(row.code, (failures.get(row.code) ?? 0) + row.runs);
  return { runs: population.map(row => runRecord(row, selection)), range: { from: report.from, to: report.to }, timeZone: report.volume.timeZone,
    total: population.length, completed: completed.length, outstanding: count(row => outstanding.has(row.status)),
    running: count(row => row.status === "running" || row.status === "cancelling"),
    waiting: count(row => ["queued", "blocked", "awaiting-approval"].includes(row.status)),
    failed: count(row => row.status === "failed"), terminal: report.terminalRuns,
    duration: { medianSeconds: presentSeconds(report.durations.medianMs),
      longestSeconds: presentSeconds(report.durations.longestMs),
      totalSeconds: report.durations.measuredRuns === 0 && report.durations.unmeasuredRuns > 0 ? null : report.durations.totalMs / 1000,
      measured: report.durations.measuredRuns, unmeasured: report.durations.unmeasuredRuns },
    failures: [...failures].map(([label, runs]) => ({ label, runs })),
    evidence: { verified: readbacks(true), unread: readbacks(false) },
    workflows, durationWorkflows: workflows.map(row => ({ ...row, completed: row.successfulTiming.measured + row.successfulTiming.unmeasured })),
    transactions: report.ledger.systems.flatMap(({ system, prod, test }) => ([
      { id: `${system}:prod`, label: `${system} settlements including operator confirmations`, count: prod, environment: "production" as const },
      { id: `${system}:test`, label: `${system} settlements including operator confirmations`, count: test, environment: "test" as const },
    ])),
    volume: report.volume, analytics: projectAnalytics(selection) };
}
