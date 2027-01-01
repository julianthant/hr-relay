import type { TypedStepView } from "./run-detail/typed-values.js";
import { TimelineStepWireSchema, type TimelineDuration, type TimelineStepWire } from "../../../models/dashboard/run-detail.js";
import type { DelegationWaitState } from "../../../models/run/summary.js";
import type { RunFoldRecord } from "../projections/run-queue-projection.js";
import { nodeIdOfTaskSpanPath } from "../lifecycle/support.js";
import { foldCategoryState, taskStateOf, type TaskSpanOutcome } from "../../../rules/runs/run-status.js";
import { ProjectionDegradedError } from "../commands/refusals.js";
import { referenceComparisonForGate } from "../../../models/processing/workbooks/reference-fields.js";
import { referenceStageSource, type projectRunTimeline } from "../../../workflow-kit/workflow-definition.js";

export function spanDuration(span: Readonly<{ startedAt?: string; endedAt?: string }>): TimelineDuration {
  if (span.endedAt === undefined) {
    return { state: "absent", reason: "this step has not ended; its span carries no end instant yet" };
  }
  if (span.startedAt === undefined) {
    return { state: "absent", reason: "no span.started was folded for this step, so it has no start instant to measure from" };
  }
  const started = Date.parse(span.startedAt);
  const ended = Date.parse(span.endedAt);
  if (!Number.isFinite(started) || !Number.isFinite(ended)) {
    return { state: "absent", reason: `this step's span instants are not both readable (${span.startedAt} → ${span.endedAt})` };
  }
  if (ended < started) {
    return { state: "absent", reason: `this step's span ended before it started (${span.startedAt} → ${span.endedAt}); the instants disagree` };
  }
  return { state: "present", ms: ended - started };
}

type TimelineStepState = TimelineStepWire["state"];

export type TimelineNotRunReason = NonNullable<TimelineStepWire["members"][number]["notRunReason"]>;

export function spanNotRunReason(
  span: Readonly<{ outcome?: TaskSpanOutcome; notRunReason?: TimelineNotRunReason }> | undefined,
  nodeId: string | undefined,
): TimelineNotRunReason | undefined {
  const reason = span?.notRunReason;
  if (reason === undefined) return undefined;
  const state = taskStateOf(span?.outcome);
  if (state !== "skipped") {
    throw new ProjectionDegradedError(
      `${nodeId === undefined ? "a task span with no resolvable node" : `node "${nodeId}"`} recorded the `
      + `not-run reason "${reason}" and an outcome this projection folds to "${state}"; a span cannot both `
      + "have not run and have finished, and this projection will not choose which half to draw",
    );
  }
  return reason;
}

type StepInput = {
  timeline: ReturnType<typeof projectRunTimeline>;
  row: RunFoldRecord;
  attempt: number;
  runTerminal: boolean;
  runCancelled: boolean;
  replaySource: (nodeId: string) => { attempt: number; claimGeneration?: number } | undefined;
  childWait: StepInput["timeline"][number] | undefined;
  cancelling: boolean;
  wait: DelegationWaitState | null | undefined;
  typed: ReadonlyMap<string, TypedStepView>;
  referenceReviews: ReadonlySet<string>;
};

function groupSpans(row: RunFoldRecord, attempt: number) {
  type SpanFold = RunFoldRecord["taskSpans"][number];
  const spansByNode = new Map<string, SpanFold[]>();
  for (const span of row.taskSpans) {
    if (span.attempt !== attempt) continue;
    const nodeId = nodeIdOfTaskSpanPath(span.spanPath);
    if (nodeId === undefined) continue;
    const bucket = spansByNode.get(nodeId);
    if (bucket === undefined) spansByNode.set(nodeId, [span]);
    else bucket.push(span);
  }
  return spansByNode;
}

type Member = {
  nodeId: string;
  label: string;
  state: TimelineStepState;
  durationMs?: number;
  executions: number;
  replayedFrom?: { attempt: number; claimGeneration?: number };
  notRunReason?: TimelineNotRunReason;
};

function memberReader({ row, attempt, replaySource }: StepInput) {
  const spansByNode = groupSpans(row, attempt);
  return (node: Readonly<{ id: string; label: string }>): Member => {
    const executions = spansByNode.get(node.id) ?? [];
    if (executions.length === 0) {

      if (row.openGates.some((gate) => gate.gate === node.id)) {
        return { nodeId: node.id, label: node.label, state: "blocked", executions: 0 };
      }
      if (row.resolvedGates.some((gate) => gate.gate === node.id)) {
        return { nodeId: node.id, label: node.label, state: "done", executions: 0 };
      }

      const replayedFrom = replaySource(node.id);
      if (replayedFrom !== undefined) {
        return { nodeId: node.id, label: node.label, state: "replayed", executions: 0, replayedFrom };
      }
      return { nodeId: node.id, label: node.label, state: "pending", executions: 0 };
    }
    return executedMember(node, executions);
  };
}

function executedMember(node: Readonly<{ id: string; label: string }>, executions: RunFoldRecord["taskSpans"]): Member {
  const ordered = [...executions].sort((a, b) =>
    (a.startedAt ?? a.endedAt ?? "").localeCompare(b.startedAt ?? b.endedAt ?? ""));
  const latest = ordered[ordered.length - 1];
  const state: TimelineStepState = taskStateOf(latest?.outcome);

  const notRunReason = spanNotRunReason(latest, node.id);
  let ms = 0;
  let measured = false;
  for (const span of executions) {
    const duration = spanDuration(span);
    if (duration.state === "present") {
      ms += duration.ms;
      measured = true;
    }
  }
  return {
    nodeId: node.id,
    label: node.label,
    state,
    ...(measured ? { durationMs: ms } : {}),
    executions: executions.length,
    ...(notRunReason === undefined ? {} : { notRunReason }),
  };
}

function separateReferenceCheckLabel(category: StepInput["timeline"][number], member: Member): string {
  const referenceCheck = category.referenceCheck;
  if (referenceCheck === undefined || !referenceCheck.nodeIds.includes(member.nodeId)) return member.label;
  const source = referenceStageSource(member.nodeId);
  const named = source === undefined ? undefined : category.nodes.find(node => node.id === source)?.label;
  return `${referenceCheck.label}: ${named ?? category.label}`;
}

function stepMembers(category: StepInput["timeline"][number], members: Member[]) {
  const referenceCheck = category.referenceCheck;
  const checks = members.filter(member => referenceCheck?.nodeIds.includes(member.nodeId));
  const start = members.findIndex(member => member === checks[0]);
  const combine = checks.every((member, index) => member === members[start + index] && member.notRunReason === undefined);
  const [firstCheck, ...laterChecks] = checks;
  const checkIds = new Set(combine ? laterChecks.map(check => check.nodeId) : []);
  const checkDurations = checks.flatMap(check => check.durationMs === undefined ? [] : [check.durationMs]);
  const checkStates = checks.map(check => check.state);
  const checkState = foldCategoryState(checkStates.map(state => state === "replayed" ? "done" : state), true);
  return members.filter(member => !checkIds.has(member.nodeId)).map(member => {
    if (referenceCheck !== undefined && member === firstCheck && checkIds.size > 0) return {
      nodeId: member.nodeId,
      additionalNodeIds: [...checkIds],
      categoryKey: category.key,
      label: referenceCheck.label,
      state: checkState,
      ...(checkDurations.length === 0 ? {} : { durationSec: Math.round(checkDurations.reduce((sum, ms) => sum + ms, 0) / 1000) }),
    };
    return {
      nodeId: member.nodeId,
      categoryKey: category.key,
      label: separateReferenceCheckLabel(category, member),
      state: member.state,
      ...(member.durationMs === undefined ? {} : { durationSec: Math.round(member.durationMs / 1000) }),
      ...(member.replayedFrom === undefined ? {} : { replayedFrom: member.replayedFrom }),
      ...(member.notRunReason === undefined ? {} : { notRunReason: member.notRunReason }),
    };
  });
}

export function buildTimelineSteps(input: StepInput): TimelineStepWire[] {
  const { runTerminal, runCancelled, wait, typed, referenceReviews } = input;
  const owner = input.childWait;
  const cancelling = input.cancelling && wait != null ? input.timeline.filter(category =>
    category.key === wait.nodeId || category.nodes.some(node => node.id === wait.nodeId)) : [];
  const memberOf = memberReader(input);
  let needsCancellationFallback = runCancelled;
  const steps = input.timeline.flatMap((category) => {
    const members = category.nodes.map(memberOf).filter(member =>
      referenceComparisonForGate(member.nodeId) === undefined
      || referenceReviews.has(member.nodeId) || member.state === "skipped");
    if (members.length === 0) return [];
    if (needsCancellationFallback && members.some(member => member.state === "cancelled")) {
      needsCancellationFallback = false;
    }
    const measured = members.filter((member) => member.durationMs !== undefined);
    const totalMs = measured.reduce((sum, member) => sum + (member.durationMs ?? 0), 0);
    const maxExecutions = Math.max(...members.map((member) => member.executions));
    return [TimelineStepWireSchema.parse({
      key: category.key,
      label: category.label,
      ...(category.system === undefined ? {} : { system: category.system }),
      ...(category === owner ? { childWait: true } : {}),
      state: wait != null && (category === owner || cancelling.includes(category))
        ? wait.state === "blocked" ? "blocked" : "active" : foldCategoryState(members.map((member) => member.state), runTerminal),
      ...(measured.length > 0 ? { durationSec: Math.round(totalMs / 1000) } : {}),
      ...(maxExecutions >= 2 ? { executions: maxExecutions } : {}),
      members: stepMembers(category, members),
      ...(category.key === undefined || members.every(member => member.notRunReason === "required-evidence-unavailable") ? {} : typed.get(category.key)),
    })];
  });
  if (needsCancellationFallback && !steps.some(step => step.state === "cancelled")) {
    const unfinished = steps.find(step => ["pending", "active", "blocked"].includes(step.state));
    if (unfinished !== undefined) unfinished.state = "cancelled";
  }
  return steps;
}
