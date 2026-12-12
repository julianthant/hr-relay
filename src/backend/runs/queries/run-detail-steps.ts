import type { TypedStepView } from "./run-detail/typed-values.js";
import { TimelineStepWireSchema, type TimelineDuration, type TimelineStepWire } from "../../../models/dashboard/run-detail.js";
import type { SubjectCheckpointSource } from "../projections/run-subject-title.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { DelegationWaitState } from "../../../models/run/summary.js";
import type { RunFoldRecord } from "../projections/run-queue-projection.js";
import { nodeIdOfTaskSpanPath } from "../lifecycle/support.js";
import { foldCategoryState, taskStateOf, type TaskSpanOutcome } from "../../../rules/runs/run-status.js";
import { ProjectionDegradedError } from "../commands/refusals.js";
import { referenceComparisonForGate } from "../../../models/processing/workbooks/reference-fields.js";
import type { projectRunTimeline } from "../../../workflow-kit/workflow-definition.js";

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

export function untakenBranchNodes(row: RunFoldRecord | undefined): ReadonlySet<string> {
  const latest = new Map<string, RunFoldRecord["taskSpans"][number]>();
  for (const span of row?.taskSpans ?? []) {
    const nodeId = nodeIdOfTaskSpanPath(span.spanPath);
    if (nodeId === undefined) continue;
    const held = latest.get(nodeId);
    if (held === undefined || (held.startedAt ?? held.endedAt ?? "").localeCompare(span.startedAt ?? span.endedAt ?? "") <= 0) latest.set(nodeId, span);
  }
  return new Set([...latest].flatMap(([nodeId, span]) => {
    const reason = spanNotRunReason(span, nodeId);
    return reason === "condition-false" || reason === "branch-not-selected" ? [nodeId] : [];
  }));
}

export function replaySourceOf(
  checkpoints: SubjectCheckpointSource,
  authority: RunRecord,
  nodeId: string,
): { attempt: number; claimGeneration?: number } | undefined {
  const { lifecycle } = authority;
  if (lifecycle.state !== "terminal" || lifecycle.outcome !== "done") return undefined;
  const stored = checkpoints.latestCheckpoint(
    authority.envelope.workflow,
    authority.envelope.itemId,
    nodeId, authority.envelope.runId,
  );
  if (stored === undefined) return undefined;
  if (stored.runId === authority.envelope.runId) return undefined;
  return {
    attempt: stored.attempt,
    ...(stored.claimGeneration === undefined ? {} : { claimGeneration: stored.claimGeneration }),
  };
}

type StepInput = {
  timeline: ReturnType<typeof projectRunTimeline>;
  row: RunFoldRecord;
  runTerminal: boolean;
  runCancelled: boolean;
  replaySource: (nodeId: string) => { attempt: number; claimGeneration?: number } | undefined;
  wait: DelegationWaitState | null | undefined;
  typed: ReadonlyMap<string, TypedStepView>;
  untaken: ReadonlySet<string>;
  referenceReviews: ReadonlySet<string>;
};

function groupSpans(row: RunFoldRecord) {
  type SpanFold = RunFoldRecord["taskSpans"][number];
  const spansByNode = new Map<string, SpanFold[]>();
  for (const span of row.taskSpans) {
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

function memberReader({ row, replaySource }: StepInput) {
  const spansByNode = groupSpans(row);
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

function stepMembers(category: StepInput["timeline"][number], members: Member[]) {
  const referenceCheck = category.referenceCheck;
  const checks = members.filter(member => referenceCheck?.nodeIds.includes(member.nodeId));
  const [firstCheck, ...laterChecks] = checks;
  const checkIds = new Set(laterChecks.map(check => check.nodeId));
  const checkDurations = checks.flatMap(check => check.durationMs === undefined ? [] : [check.durationMs]);
  const checkStates = checks.map(check => check.state);
  const checkState = foldCategoryState(checkStates.map(state => state === "replayed" ? "done" : state), true);
  return members.filter(member => !checkIds.has(member.nodeId)).map(member => {
    if (referenceCheck !== undefined && member === firstCheck && laterChecks.length > 0) return {
      nodeId: member.nodeId,
      additionalNodeIds: [...checkIds],
      categoryKey: category.key,
      label: referenceCheck.label,
      state: checkState === "done" && checkStates.includes("skipped") ? "skipped" : checkState,
      ...(checkDurations.length === 0 ? {} : { durationSec: Math.round(checkDurations.reduce((sum, ms) => sum + ms, 0) / 1000) }),
    };
    return {
      nodeId: member.nodeId,
      categoryKey: category.key,
      label: member === firstCheck && referenceCheck !== undefined ? referenceCheck.label : member.label,
      state: member.state,
      ...(member.durationMs === undefined ? {} : { durationSec: Math.round(member.durationMs / 1000) }),
      ...(member.replayedFrom === undefined ? {} : { replayedFrom: member.replayedFrom }),
      ...(member.notRunReason === undefined ? {} : { notRunReason: member.notRunReason }),
    };
  });
}

export function buildTimelineSteps(input: StepInput): TimelineStepWire[] {
  const { timeline, runTerminal, runCancelled, wait, typed, untaken, referenceReviews } = input;
  const memberOf = memberReader(input);
  const steps = timeline.flatMap((category) => {
    const members = category.nodes.filter(node =>
      referenceComparisonForGate(node.id) === undefined ? !untaken.has(node.id) : referenceReviews.has(node.id)).map(memberOf);
    if (members.length === 0) return [];
    const measured = members.filter((member) => member.durationMs !== undefined);
    const totalMs = measured.reduce((sum, member) => sum + (member.durationMs ?? 0), 0);
    const maxExecutions = Math.max(...members.map((member) => member.executions));
    return [TimelineStepWireSchema.parse({
      key: category.key,
      label: category.label,
      ...(category.system === undefined ? {} : { system: category.system }),
      state: wait != null && (category.key === wait.nodeId || category.nodes.some(node => node.id === wait.nodeId))
        ? wait.state === "blocked" ? "blocked" : "active" : foldCategoryState(members.map((member) => member.state), runTerminal),
      ...(measured.length > 0 ? { durationSec: Math.round(totalMs / 1000) } : {}),
      ...(maxExecutions >= 2 ? { executions: maxExecutions } : {}),
      members: stepMembers(category, members),
      ...(category.key === undefined || members.every(member => member.notRunReason === "required-evidence-unavailable") ? {} : typed.get(category.key)),
    })];
  });
  if (runCancelled) {
    const unfinished = steps.find(step => ["pending", "active", "blocked", "cancelled"].includes(step.state));
    if (unfinished !== undefined) unfinished.state = "cancelled";
  }
  return steps;
}
