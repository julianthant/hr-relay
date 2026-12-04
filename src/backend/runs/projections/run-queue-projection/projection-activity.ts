import { z } from "zod";
import type { ActivityAssistantUsage, ActivityLedgerBlock, ActivityReportWire } from "../../../../models/dashboard/activity.js";
import { isQueueTopLevel } from "../../../../models/dashboard/queue-parent.js";
import { searchPartitionDay } from "../../../../models/dashboard/search-calendar.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { RunSummary } from "../../../../models/run/summary.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { ProjectionDegradedError } from "../../commands/refusals.js";
import { buildActivityReport, failureStepOfTaskSpans, type ActivityReportRow } from "../../queries/activity-analytics.js";
import { canonicalRunChildren, listCanonicalRuns } from "../../queries/canonical-runs.js";
import { openQueueRowRead, servedWorkflowId, type QueueRowRead } from "./projection-row-reads.js";
import { projectQueueRow } from "./projection-rows.js";
import type { QueueProjectionReadDeps, RunQueueProjectionHealth } from "./projection-types.js";

export interface QueueActivityDeps extends QueueProjectionReadDeps {
  readonly assistantUsage?: (from: string, to: string, generatedAt: string) => ActivityAssistantUsage;
  readonly clock: Clock;
  // Activity write-ledger totals come from their separate durable authority.
  readonly ledger: {
    foldActivityRange(from: string, to: string): ActivityLedgerBlock;
  };
}

function activityTerminal(run: RunRecord, authority: QueueProjectionReadDeps["authority"]): ActivityReportRow["terminal"] {
  const { lifecycle } = run;
  if (lifecycle.state !== "terminal") return undefined;
  if (lifecycle.failureId === undefined) return { outcome: lifecycle.outcome };
  const failure = authority.getFailure(lifecycle.failureId);
  if (failure === undefined) {
    throw new Error(`run ${run.envelope.runId} settled failed against failure ${lifecycle.failureId}, which authority does not hold; `
      + "refusing to report a failure breakdown with a hole in it");
  }
  return { outcome: lifecycle.outcome, failure };
}

function projectActivityRow({ day, run, children, read, deps }: {
  day: string;
  run: RunRecord;
  children: readonly RunRecord[];
  read: QueueRowRead;
  deps: QueueProjectionReadDeps;
}): ActivityReportRow {
  const { envelope, lifecycle } = run;
  const { runId, workflow, enqueuedAt } = envelope;
  const { surface, warningVerdict } = projectQueueRow({ run, children, read, deps });
  const durationMs = lifecycle.state === "terminal" && surface.endedAt.state === "present"
    ? Math.max(0, Date.parse(surface.endedAt.value) - Date.parse(surface.startedAt))
    : null;
  const failureStep = surface.status === "failed"
    ? failureStepOfTaskSpans(read.presentation(run).steps, deps.descriptors.resolve(workflow)?.timeline)
    : undefined;
  const terminal = activityTerminal(run, deps.authority);
  const completion = warningVerdict.kind === "present" ? "warnings"
    : warningVerdict.kind === "none" ? "readBack" : "warningsUnknown";
  return {
    day, enqueuedAt, workflowId: servedWorkflowId(deps.descriptors, workflow), runId, parentRunId: envelope.parent?.runId ?? null,
    status: surface.status, lifecycleState: lifecycle.state, durationMs, completion,
    ...(terminal === undefined ? {} : { terminal }), ...(failureStep === undefined ? {} : { failureStep }),
  };
}

export function readQueueActivity({ from, to, health, deps }: {
  from: string;
  to: string;
  health: RunQueueProjectionHealth;
  deps: QueueActivityDeps;
}): ActivityReportWire {
  if (deps.reader.summaries !== undefined) return deps.reader.summaries.activity(from, to);
  if (health.state === "degraded") {
    throw new ProjectionDegradedError(
      `the run/queue projection is degraded and refuses to serve activity aggregates: ${health.lastError ?? "unknown"}`,
    );
  }
  const start = z.iso.date().parse(from);
  const end = z.iso.date().parse(to);
  if (start > end) throw new Error(`activity range ${start}..${end} ends before it starts`);

  const rows: ActivityReportRow[] = [];
  const people: RunSummary["person"][] = [];
  const runs = listCanonicalRuns(deps.reader, "live");
  const read = openQueueRowRead(deps, { runs });
  const children = canonicalRunChildren(runs);
  for (const run of runs) {
    const { envelope } = run;
    const { runId, workflow, enqueuedAt } = envelope;
    const day = searchPartitionDay(new Date(enqueuedAt));
    if (day < start || day > end) continue;

    if (envelope.shape !== "operation" && workflow === "separations") {
      people.push(deps.authority.canonicalPerson?.(runId)
        ?? { state: "unavailable", reason: "canonical-result-reader-unavailable" });
    }
    if (!isQueueTopLevel({ parent: read.parentFact(run) })) continue;
    rows.push(projectActivityRow({ day, run, children: children.get(runId) ?? [], read, deps }));
  }

  const generatedAt = deps.clock.now().toISOString();
  return buildActivityReport({
    from: start, to: end, generatedAt, rows, people, descriptors: deps.descriptors,
    assistantUsage: () => {
      if (deps.assistantUsage === undefined) throw new Error("assistant-usage-source-unavailable");
      return deps.assistantUsage(start, end, generatedAt);
    },
    ledger: () => deps.ledger.foldActivityRange(start, end),
  });
}
