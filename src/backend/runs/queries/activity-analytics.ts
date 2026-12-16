import { nodeIdOfTaskSpanPath } from "../../runs/lifecycle/support.js";
import type {
  ActivityDayTotal,
  ActivityFailureStep,
  ActivityMedianDuration,
  ActivityOutcomeSplit,
} from "../../../models/dashboard/activity.js";
import { activityMedian, activityOutcomeClass } from "../../../rules/activity/activity-stats.js";
import { ErrorCodeSchema, NodeIdSchema, type NodeId } from "../../../rules/identity/ids.js";
import type { QueueStatusSchema } from "../../../models/dashboard/projection.js";
import type { z } from "zod";
import type { ActivityReportWire, ActivityWorkflowTotal } from "../../../models/dashboard/activity.js";
import { foldActivityReport, type ActivityReportInput } from "./activity-report-totals.js";
import type { RunRecord } from "../../../models/run/record.js";

type QueueStatus = z.infer<typeof QueueStatusSchema>;

const NO_FAILED_SPAN = "the failed run has no task span that records the step where it failed";
const NO_NODE = "the failed task span does not name a workflow node";
const NO_TITLE = "the failed task span has no readable step title";

export type ActivityTaskSpan = {
  attempt: number;
  spanPath: string;
  name: string;
  startedAt?: string;
  endedAt?: string;
  outcome?: "done" | "failed" | "cancelled" | "discarded" | "skipped" | "interrupted" | "superseded";
};

type StepTimeline = readonly { label: string; nodes: readonly { id: string; label: string }[] }[];

function readableStepTitle(title: string, nodeId: string, spanPath: string): boolean {
  return title.length > 0 && title !== nodeId && title !== spanPath && !ErrorCodeSchema.safeParse(title).success;
}

function endedInstant(span: ActivityTaskSpan): number {
  if (span.endedAt === undefined) return Number.NEGATIVE_INFINITY;
  const instant = Date.parse(span.endedAt);
  if (!Number.isFinite(instant)) throw new Error(`activity-failure-step-ended-at-invalid: ${span.spanPath}`);
  return instant;
}

function compareEndedAt(left: ActivityTaskSpan, right: ActivityTaskSpan): number {
  const leftInstant = endedInstant(left);
  const rightInstant = endedInstant(right);
  if (leftInstant !== rightInstant) return leftInstant < rightInstant ? -1 : 1;
  return left.spanPath.localeCompare(right.spanPath);
}

export function failureStepOfTaskSpans(spans: readonly ActivityTaskSpan[], timeline: StepTimeline | undefined): { state: "known"; nodeId: NodeId; title: string } | { state: "unavailable"; reason: string } {
  const failed = spans.filter(span => span.outcome === "failed").sort(compareEndedAt);
  const span = failed.at(-1);
  if (span === undefined) return { state: "unavailable", reason: NO_FAILED_SPAN };
  const nodeId = nodeIdOfTaskSpanPath(span.spanPath);
  const parsed = nodeId === undefined ? undefined : NodeIdSchema.safeParse(nodeId);
  if (parsed === undefined || !parsed.success) return { state: "unavailable", reason: NO_NODE };
  const categories = (timeline ?? []).filter(category => category.nodes.some(node => node.id === parsed.data));
  if (categories.length > 1) throw new Error("activity-failure-step-category-ambiguous");
  const category = categories[0];
  const node = category?.nodes.find(entry => entry.id === parsed.data);
  const title = [category?.label, node?.label, span.name].find(candidate => candidate !== undefined && readableStepTitle(candidate, parsed.data, span.spanPath));
  return title === undefined
    ? { state: "unavailable", reason: NO_TITLE }
    : { state: "known", nodeId: parsed.data, title };
}

type DayBucket = { runs: number; outcomes: ActivityOutcomeSplit; samples: number[] };
type WorkflowBucket = DayBucket & { days: Map<string, DayBucket>; steps: Map<string, ActivityFailureStep> };

function emptySplit(): ActivityOutcomeSplit {
  return { done: 0, failed: 0, attention: 0 };
}

function emptyDay(): DayBucket {
  return { runs: 0, outcomes: emptySplit(), samples: [] };
}

function dayWire(day: string, bucket: DayBucket): ActivityDayTotal {
  return { day, runs: bucket.runs, outcomes: bucket.outcomes, typicalTime: activityMedian(bucket.samples) };
}

function stepKey(step: { state: "known"; nodeId: NodeId; title: string } | { state: "unavailable"; reason: string }): string {
  return step.state === "known" ? `known\u0000${step.nodeId}\u0000${step.title}` : `unavailable\u0000${step.reason}`;
}

export type ActivityAnalyticsWorkflow = {
  outcomes: ActivityOutcomeSplit;
  days: ActivityDayTotal[];
  failedAt: ActivityFailureStep[];
  typicalMedian: ActivityMedianDuration;
};

type Observation = {
  workflowId: string;
  day: string;
  status: QueueStatus;
  lifecycleState: string;
  durationMs: number | null;
  failureStep?: { state: "known"; nodeId: NodeId; title: string } | { state: "unavailable"; reason: string };
};

function observeDay(workflow: WorkflowBucket, days: Map<string, DayBucket>, outcomeSplit: ActivityOutcomeSplit, input: Observation) {
  const reportDay = days.get(input.day) ?? emptyDay();
  const workflowDay = workflow.days.get(input.day) ?? emptyDay();
  reportDay.runs += 1;
  workflow.runs += 1;
  workflowDay.runs += 1;
  const outcome = input.status === "interrupted" ? "attention" : activityOutcomeClass(input.status, input.lifecycleState);
  if (outcome !== undefined) {
    outcomeSplit[outcome] += 1;
    reportDay.outcomes[outcome] += 1;
    workflow.outcomes[outcome] += 1;
    workflowDay.outcomes[outcome] += 1;
  }
  if (input.durationMs !== null) {
    reportDay.samples.push(input.durationMs);
    workflow.samples.push(input.durationMs);
    workflowDay.samples.push(input.durationMs);
  }
  if (input.status === "failed") {
    const step = input.failureStep ?? { state: "unavailable" as const, reason: NO_FAILED_SPAN };
    const key = stepKey(step);
    const current = workflow.steps.get(key);
    workflow.steps.set(key, current === undefined ? { ...step, runs: 1 } : { ...current, runs: current.runs + 1 });
  }
  days.set(input.day, reportDay);
  workflow.days.set(input.day, workflowDay);
}

function workflowAnalytics(workflows: Map<string, WorkflowBucket>, workflowId: string): ActivityAnalyticsWorkflow {
  const workflow = workflows.get(workflowId);
  if (workflow === undefined) throw new Error("activity-analytics-workflow-missing");
  const failedAt = [...workflow.steps.values()].sort((left, right) => {
    if (left.state !== right.state) return left.state === "known" ? -1 : 1;
    if (left.state === "known" && right.state === "known") return left.nodeId.localeCompare(right.nodeId) || left.title.localeCompare(right.title);
    if (left.state === "unavailable" && right.state === "unavailable") return left.reason.localeCompare(right.reason);
    return 0;
  });
  return {
    outcomes: workflow.outcomes,
    days: [...workflow.days.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([day, bucket]) => dayWire(day, bucket)),
    failedAt,
    typicalMedian: activityMedian(workflow.samples),
  };
}

export function createActivityAnalytics() {
  const outcomeSplit = emptySplit();
  const days = new Map<string, DayBucket>();
  const workflows = new Map<string, WorkflowBucket>();
  const bucketFor = (workflowId: string): WorkflowBucket => {
    const existing = workflows.get(workflowId);
    if (existing !== undefined) return existing;
    const created: WorkflowBucket = { ...emptyDay(), days: new Map(), steps: new Map() };
    workflows.set(workflowId, created);
    return created;
  };
  return {
    observe(input: Observation) {
      observeDay(bucketFor(input.workflowId), days, outcomeSplit, input);
    },
    outcomeSplit(): ActivityOutcomeSplit {
      return outcomeSplit;
    },
    days(): ActivityDayTotal[] {
      return [...days.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([day, bucket]) => dayWire(day, bucket));
    },
    workflow(workflowId: string): ActivityAnalyticsWorkflow {
      return workflowAnalytics(workflows, workflowId);
    },
  };
}

export type ActivityReportRow = Parameters<ReturnType<typeof createActivityAnalytics>["observe"]>[0] & {
  runId: string;
  enqueuedAt: string;
  parentRunId: string | null;
  completion: keyof ActivityWorkflowTotal["completion"];
  terminal?: {
    outcome: Extract<RunRecord["lifecycle"], { state: "terminal" }>["outcome"];
    failure?: { code: string; transient: boolean };
  };
};

export function buildActivityReport(input: ActivityReportInput): ActivityReportWire {
  const report = buildActivityReportChunks(input, false).next();
  if (!report.done) throw new Error("activity-report-synchronous-fold-yielded");
  return report.value;
}

export function* buildActivityReportChunks(input: ActivityReportInput, chunked: boolean): Generator<void, ActivityReportWire, void> {
  return yield* foldActivityReport(input, chunked, createActivityAnalytics);
}
