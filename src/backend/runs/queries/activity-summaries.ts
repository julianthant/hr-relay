import { queryAssistantUsageChunks } from "../../assistant/usage-counts.js";
import { z } from "zod";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { PACIFIC_TIME_ZONE } from "../../../models/dashboard/search-calendar.js";
import { deriveRunStatus } from "../../../rules/runs/run-status.js";
import { deriveCanonicalPerson } from "../../../rules/runs/summary-derivation.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { ActivityReportWire, ActivityPopulationRun } from "../../../models/dashboard/activity.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { RunEvidenceReceipt } from "../../../models/trust/evidence.js";
import { buildActivityReportChunks, type ActivityReportRow } from "./activity-analytics.js";
import { createActivityDatePartReader } from "../../../rules/activity/activity-volume.js";
import type { NodeId } from "../../../rules/identity/ids.js";
import { readActivityDurations, type ActivityTimingSource } from "./activity-timing.js";
import { dashboardReadSlice } from "../../storage/sqlite/dashboard-read-slice.js";
import { RunSubjectTitleSchema, serveRunProjection } from "../projections/served-run-projection.js";
import { readStoredRunTitle, storedWorkflowView } from "./stored-run-read.js";

type ActivityRun = ReturnType<AuthorityDatabase["dashboard"]["readActivityRuns"]>[number];
type ActivityPageSelection = NonNullable<Parameters<AuthorityDatabase["dashboard"]["readActivityRuns"]>[2]>;
type ActivitySummaryRun = Omit<ActivityPopulationRun, "shape"> & Pick<RunRecord["envelope"], "shape">;

function shiftActivityDay(value:string,days:number):string {
  const date=new Date(`${value}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate()+days);
  if(date.getUTCFullYear()<0)return "0000-01-01";
  if(date.getUTCFullYear()>9999)return "9999-12-31";
  return date.toISOString().slice(0,10);
}

export function visitActivitySummaryRange(database: AuthorityDatabase, from: string, to: string,
  { timeZone, visit }: { timeZone: string; visit: (row: ActivityRun) => void }) {
  for (const page of activityRunPages(database, { from, to }, timeZone, false)) for (const row of page) visit(row);
}

function* activityRunPages(database: AuthorityDatabase, { from, to }: { from: string; to: string }, timeZone: string, chunked: boolean) {
  const reportDayOf = createActivityDatePartReader(timeZone);
  const lower = shiftActivityDay(from, -2), upper = shiftActivityDay(to, 2), limit = 4;
  const inRange = (rows: ActivityRun[]) => rows.filter(row => {
      const { workflow, enqueuedAt } = row.run.envelope;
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
    yield inRange(database.dashboard.readActivityRuns(lower, upper));
    return;
  }
  const workflows = database.dashboard.activityRunWorkflows();
  for (const page of activityWorkflowPages(database, { from: lower, to: upper }, { workflows, limit })) yield inRange(page);
}

export function* activityWorkflowPages(database: AuthorityDatabase, { from, to }: { from: string; to: string },
  { workflows, ...selection }: Omit<ActivityPageSelection, "workflow" | "after"> & { workflows: readonly string[] }): Generator<ActivityRun[], void, void> {
  for (const workflow of workflows) {
    let after: readonly [string, string] | undefined;
    for (;;) {
      const page = database.dashboard.readActivityRuns(from, to, { ...selection, workflow, ...(after === undefined ? {} : { after }) });
      yield page;
      const last = page.at(-1);
      if (last === undefined || page.length < selection.limit) break;
      after = [last.localDay, last.run.envelope.runId];
    }
  }
}

export function readRunActivityEvidence(database: AuthorityDatabase, { lifecycle, envelope: { runId } }: RunRecord) {
  const terminal = lifecycle.state === "terminal" ? [runId] : [];
  const failureId = lifecycle.state === "terminal" ? lifecycle.failureId : undefined;
  const evidence = database.dashboard.readActivityEvidence({
    terminal, people: terminal, failures: failureId === undefined ? [] : [failureId], untitled: [],
  }, true);
  return {
    receipt: evidence.receipts.get(runId), result: evidence.people.get(runId),
    failure: failureId === undefined ? undefined : evidence.failures.get(failureId),
  };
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
  return database.withAuthorityReadSnapshot(() => finishActivityRead(activitySummaryChunks(database, input, deps, { visitTopLevel, chunked: false })));
}

type SummaryContext = {
  database: AuthorityDatabase;
  deps: ActivitySummaryDeps;
  evidence: ReturnType<AuthorityDatabase["dashboard"]["readActivityEvidence"]>;
  visitTopLevel: ((row: ActivitySummaryRun) => void) | undefined;
  durations: ReadonlyMap<string, number> | undefined;
};

function terminalFacts(run: ActivityRun["run"], status: ActivityReportRow["status"], { evidence, deps }: SummaryContext) {
  const { lifecycle, envelope: { workflow, runId, attempt } } = run;
  let terminal: ActivityReportRow["terminal"];
  let step: ActivityReportRow["failureStep"];
  if (lifecycle.state === "terminal") {
    terminal = { outcome: lifecycle.outcome };
    if (lifecycle.failureId !== undefined) {
      const failure = evidence.failures.get(lifecycle.failureId);
      if (failure === undefined || failure.runId !== runId || failure.workflowId !== workflow || failure.attempt !== attempt) throw new Error("run-summary-failure-unavailable");
      terminal.failure = { code: failure.code, transient: failure.transient };
      if (status === "failed") step = failureStep(failure.nodeId, deps.descriptors.resolve(workflow));
    }
  }
  return { terminal, step };
}

function durationOf({ lifecycle, envelope: { runId, enqueuedAt } }: ActivityRun["run"], durations: SummaryContext["durations"]) {
  const elapsed = durations === undefined
    ? (lifecycle.state === "terminal" ? Date.parse(lifecycle.endedAt) - Date.parse(enqueuedAt) : -1)
    : (durations.get(runId) ?? -1);
  return elapsed >= 0 ? elapsed : null;
}

function completionOf(receipt: RunEvidenceReceipt | undefined): ActivityReportRow["completion"] {
  if (receipt === undefined) return "warningsUnknown";
  if (receipt.warnings.length > 0) return "warnings";
  const confirmed = receipt.result === "verified-done" || receipt.actions.some(action => action.proved?.proofSource === "operator-attestation");
  return confirmed ? "readBack" : "warningsUnknown";
}

function summaryRow({ run, localDay, delegationWait }: ActivityRun, context: SummaryContext): ActivityReportRow {
  const { database, deps, evidence, visitTopLevel, durations } = context;
  const { lifecycle } = run;
  const { workflow, runId, enqueuedAt, attempt, shape } = run.envelope;
  const status = deriveRunStatus({ ...run, delegationWait });
  const durationMs = durationOf(run, durations);
  const parentRunId = run.envelope.parent?.runId ?? null;
  const receipt = evidence.receipts.get(runId);
  const warningCount = receipt?.warnings.length ?? null;
  const { terminal, step } = terminalFacts(run, status, context);
  const availability = storedWorkflowView(id => deps.descriptors.resolve(id), workflow);
  if (visitTopLevel !== undefined) {
    const subject = readStoredRunTitle(availability, run, () => run.displayName ?? evidence.titles.get(runId) ?? workflow);
    const title = serveRunProjection(RunSubjectTitleSchema, subject, run, id => database.authority.runs.get(id));
    visitTopLevel({ runId, workflowId: availability.workflowId, title, attempt, day: localDay, parentRunId, shape, status,
      terminal: terminal !== undefined, durationMs, receiptResult: receipt?.result ?? null, warningCount,
      readback: receipt === undefined ? null : receipt.result === "verified-done" });
  }
  const completion = completionOf(receipt);
  return { day: localDay, enqueuedAt, workflowId: availability.workflowId, runId, parentRunId, status, lifecycleState: lifecycle.state, durationMs, completion,
    ...(terminal === undefined ? {} : { terminal }), ...(step === undefined ? {} : { failureStep: step }) };
}

export function* activitySummaryChunks(database: AuthorityDatabase, input: ActivitySummaryInput, deps: ActivitySummaryDeps,
  { visitTopLevel, chunked = true }: { visitTopLevel?: SummaryContext["visitTopLevel"]; chunked?: boolean }): Generator<void, ActivityReportWire, void> {
  const bounds = z.strictObject({ from: z.iso.date(), to: z.iso.date(), generatedAt: z.iso.datetime({ offset: true }) }).parse(input);
  if (bounds.from > bounds.to) throw new Error("run-summary-range-invalid");

  const people: ReturnType<typeof deriveCanonicalPerson>[] = [];
  const reportRows: ActivityReportRow[] = [];
  const check = dashboardReadSlice(chunked);
  for (const page of activityRunPages(database, bounds, PACIFIC_TIME_ZONE, chunked)) {
    if (chunked) yield;
    if (page.length === 0) continue;
    const inRange = page.filter(row => row.topLevel);
    const peopleRuns = page.map(row => row.run).filter(run => run.envelope.workflow === "separations" && run.envelope.shape !== "operation");
    const evidence = database.dashboard.readActivityEvidence({
      terminal: inRange.flatMap(({ run }) => run.lifecycle.state === "terminal" ? [run.envelope.runId] : []),
      people: peopleRuns.flatMap(run => run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done" ? [run.envelope.runId] : []),
      failures: inRange.flatMap(({ run }) => run.lifecycle.state === "terminal" && run.lifecycle.failureId !== undefined ? [run.lifecycle.failureId] : []),
      untitled: visitTopLevel === undefined ? [] : inRange.flatMap(({ run }) => run.displayName === undefined ? [run.envelope.runId] : []),
    }, chunked);
    if (chunked) yield;
    for (const run of peopleRuns) people.push(deriveCanonicalPerson(run, evidence.people.get(run.envelope.runId) ?? null));
    const durations = deps.timing === undefined ? undefined : readActivityDurations(deps.timing, inRange.map(({ run }) => run));

    const context = { database, deps, evidence, visitTopLevel, durations };
    for (const row of inRange) {
      reportRows.push(summaryRow(row, context));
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
