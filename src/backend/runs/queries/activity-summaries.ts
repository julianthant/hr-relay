import { queryAssistantUsageChunks } from "../../assistant/usage-counts.js";
import { z } from "zod";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { PACIFIC_TIME_ZONE } from "../../../models/dashboard/search-calendar.js";
import { deriveRunStatus } from "../../../rules/runs/run-status.js";
import { deriveCanonicalPerson } from "../../../rules/runs/summary-derivation.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { ActivityReportWire } from "../../../models/dashboard/activity.js";
import type { ActivityPopulationRun } from "../../../models/dashboard/activity-population.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../models/dashboard/projection.js";
import type { RunRecord } from "../../../models/run/record.js";
import { buildActivityReportChunks, type ActivityReportRow } from "./activity-analytics.js";
import { createActivityDatePartReader } from "../../../models/dashboard/activity-volume.js";
import type { NodeId } from "../../../rules/identity/ids.js";
import { readActivityDurations, type ActivityTimingSource } from "./activity-timing.js";
import { dashboardReadSlice } from "../../storage/sqlite/dashboard-read-slice.js";
import { RunSubjectTitleSchema, serveRunProjection } from "../projections/served-run-projection.js";

type ActivityRun = ReturnType<AuthorityDatabase["readActivityRuns"]>[number];
type ActivitySummaryRun = Omit<ActivityPopulationRun, "shape"> & Pick<RunRecord["envelope"], "shape">;

/** A zone change can shift a local date by at most two days; inspect that bounded edge so it cannot hide a run as zero. */
function shiftActivityDay(value:string,days:number):string {
  const date=new Date(`${value}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate()+days);
  if(date.getUTCFullYear()<0)return "0000-01-01";
  if(date.getUTCFullYear()>9999)return "9999-12-31";
  return date.toISOString().slice(0,10);
}

export function visitActivitySummaryRange(database: AuthorityDatabase, from: string, to: string, timeZone: string, visit: (row: ActivityRun) => void) {
  for (const page of activityRunPages(database, from, to, timeZone, false)) for (const row of page) visit(row);
}

function* activityRunPages(database: AuthorityDatabase, from: string, to: string, timeZone: string, chunked: boolean) {
  const reportDayOf = createActivityDatePartReader(timeZone);
  const lower = shiftActivityDay(from, -2), upper = shiftActivityDay(to, 2), limit = 4;
  const inRange = (rows: ActivityRun[]) => rows.filter(row => {
      const { workflow, enqueuedAt } = row.run.envelope;
      // Separations uses canonical person evidence from inline runs as well.
      if (timeZone === PACIFIC_TIME_ZONE && workflow !== "separations" && !row.topLevel) return false;
      const enqueuedDay = reportDayOf(enqueuedAt);
      const storedDayIsInRange = row.localDay >= from && row.localDay <= to;
      if (row.localDay !== enqueuedDay) {
        if (storedDayIsInRange || (enqueuedDay >= from && enqueuedDay <= to)) throw new Error("activity-summary-local-day-time-zone-mismatch");
        return false;
      }
      return storedDayIsInRange;
  });
  if (!chunked) {
    yield inRange(database.readActivityRuns(lower, upper));
    return;
  }
  for (const workflow of database.activityRunWorkflows()) {
    let after: readonly [string, string] | undefined;
    for (;;) {
      const page = database.readActivityRuns(lower, upper, { workflow, limit, ...(after === undefined ? {} : { after }) });
      yield inRange(page);
      const last = page.at(-1);
      if (last === undefined || page.length < limit) break;
      after = [last.localDay, last.run.envelope.runId];
    }
  }
}

function failureStep(nodeId: NodeId | undefined, descriptor: AnyWorkflowDescriptor | undefined): ActivityReportRow["failureStep"] {
  if (nodeId === undefined) return { state: "unavailable", reason: "the failure record does not name a workflow node" };
  const categories = descriptor?.timeline.filter(category => category.nodes.some(node => node.id === nodeId)) ?? [];
  if (categories.length > 1) throw new Error("activity-failure-step-category-ambiguous");
  const category = categories[0];
  const title = category?.label || category?.nodes.find(node => node.id === nodeId)?.label;
  return title === undefined ? { state: "unavailable", reason: "the recorded workflow node has no registered step title" } : { state: "known", nodeId, title };
}

export function finishActivityRead<Result>(read: Generator<void, Result, void>): Result {
  for (;;) {
    const step = read.next();
    if (step.done) return step.value;
  }
}

type ActivitySummaryInput = { from: string; to: string; generatedAt: string };
type ActivitySummaryDeps = {
  descriptors: { resolve(workflow: string): AnyWorkflowDescriptor | undefined };
  ledger: { foldActivityRange(from: string, to: string): ActivityReportWire["ledger"] };
  timing?: ActivityTimingSource;
};

export function queryActivitySummaries(database: AuthorityDatabase, input: ActivitySummaryInput, deps: ActivitySummaryDeps, visitTopLevel?: (row: ActivitySummaryRun) => void): ActivityReportWire {
  return database.withAuthorityReadSnapshot(() => finishActivityRead(activitySummaryChunks(database, input, deps, visitTopLevel, false)));
}

export function* activitySummaryChunks(database: AuthorityDatabase, input: ActivitySummaryInput, deps: ActivitySummaryDeps,
  visitTopLevel?: (row: ActivitySummaryRun) => void, chunked = true): Generator<void, ActivityReportWire, void> {
  const bounds = z.strictObject({ from: z.iso.date(), to: z.iso.date(), generatedAt: z.iso.datetime({ offset: true }) }).parse(input);
  if (bounds.from > bounds.to) throw new Error("run-summary-range-invalid");

  const people: ReturnType<typeof deriveCanonicalPerson>[] = [];
  const reportRows: ActivityReportRow[] = [];
  const check = dashboardReadSlice(chunked);
  for (const page of activityRunPages(database, bounds.from, bounds.to, PACIFIC_TIME_ZONE, chunked)) {
    if (chunked) yield;
    if (page.length === 0) continue;
    const inRange = page.filter(row => row.topLevel);
    const peopleRuns = page.map(row => row.run).filter(run => run.envelope.workflow === "separations" && run.envelope.shape !== "operation");
    const evidence = database.readActivityEvidence({
      terminal: inRange.flatMap(({ run }) => run.lifecycle.state === "terminal" ? [run.envelope.runId] : []),
      people: peopleRuns.flatMap(run => run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done" ? [run.envelope.runId] : []),
      failures: inRange.flatMap(({ run }) => run.lifecycle.state === "terminal" && run.lifecycle.failureId !== undefined ? [run.lifecycle.failureId] : []),
      untitled: visitTopLevel === undefined ? [] : inRange.flatMap(({ run }) => run.displayName === undefined ? [run.envelope.runId] : []),
    }, chunked);
    if (chunked) yield;
    for (const run of peopleRuns) people.push(deriveCanonicalPerson(run, evidence.people.get(run.envelope.runId) ?? null));
    const durations = deps.timing === undefined ? undefined : readActivityDurations(deps.timing, inRange.map(({ run }) => run));

    function* rows(): Generator<ActivityReportRow> {
      for (const { run, localDay, delegationWait } of inRange) {
        const { lifecycle } = run;
        const { workflow, runId, enqueuedAt, attempt, shape } = run.envelope;
        const status = deriveRunStatus({ ...run, delegationWait });
        const elapsed = durations === undefined
          ? (lifecycle.state === "terminal" ? Date.parse(lifecycle.endedAt) - Date.parse(enqueuedAt) : -1)
          : (durations.get(runId) ?? -1);
        const durationMs = elapsed >= 0 ? elapsed : null;
        const parentRunId = run.envelope.parent?.runId ?? null;
        const receipt = evidence.receipts.get(runId);
        const warningCount = receipt?.warnings.length ?? null;
        const descriptor = visitTopLevel !== undefined || lifecycle.state === "terminal" && lifecycle.failureId !== undefined
          ? deps.descriptors.resolve(workflow) : undefined;
        let terminal: ActivityReportRow["terminal"];
        let step: ActivityReportRow["failureStep"];
        if (lifecycle.state === "terminal") {
          terminal = { outcome: lifecycle.outcome };
          if (lifecycle.failureId !== undefined) {
            const failure = evidence.failures.get(lifecycle.failureId);
            if (failure === undefined || failure.runId !== runId || failure.workflowId !== workflow || failure.attempt !== attempt) throw new Error("run-summary-failure-unavailable");
            terminal.failure = { code: failure.code, transient: failure.transient };
            if (status === "failed") step = failureStep(failure.nodeId, descriptor);
          }
        }
        if (visitTopLevel !== undefined) {
          const title = serveRunProjection(RunSubjectTitleSchema, run.displayName
            ?? (descriptor === undefined ? UNAVAILABLE_WORKFLOW_LABEL : evidence.titles.get(runId) ?? workflow), run, id => database.authority.runs.get(id));
          visitTopLevel({ runId, workflowId: workflow, title, attempt, day: localDay, parentRunId, shape, status,
            terminal: terminal !== undefined, durationMs, receiptResult: receipt?.result ?? null, warningCount,
            readback: receipt === undefined ? null : receipt.result === "verified-done" });
        }
        const completion = warningCount !== null && warningCount > 0 ? "warnings"
          : warningCount === 0 && receipt?.result === "verified-done" ? "readBack" : "warningsUnknown";
        yield { day: localDay, enqueuedAt, workflowId: workflow, runId, parentRunId, status, lifecycleState: lifecycle.state, durationMs, completion,
          ...(terminal === undefined ? {} : { terminal }), ...(step === undefined ? {} : { failureStep: step }) };
      }
    }

    for (const row of rows()) {
      reportRows.push(row);
      yield* check();
    }
    if (chunked) yield;
  }
  const assistantUsage = yield* queryAssistantUsageChunks(database, bounds, chunked);
  if (chunked) yield;
  const ledger = deps.ledger.foldActivityRange(bounds.from, bounds.to);
  if (chunked) yield;
  return yield* buildActivityReportChunks({
    ...bounds, rows: reportRows, people, descriptors: deps.descriptors,
    assistantUsage: () => assistantUsage, ledger: () => ledger,
  }, chunked);
}
