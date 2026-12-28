import type { QueueSurfaceWire } from "../../../../models/dashboard/projection.js";
import { referenceComparisonForGate } from "../../../../models/processing/workbooks/reference-fields.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { DelegationWaitState } from "../../../../models/run/summary.js";
import { runPositionOf, stageStateAt, stepStateAt, taskStateOf, type RunPosition, type TaskExecutionState } from "../../../../rules/runs/run-status.js";
import { runTimelineOwnerResolver } from "../../../../rules/runs/run-timeline-owner.js";
import { projectRunTimeline } from "../../../../workflow-kit/workflow-definition.js";
import { nodeIdOfTaskSpanPath } from "../../lifecycle/support.js";
import { hasRunDescriptorDrift } from "../../queries/run-timeline-compatibility.js";
import { readStoredGateRecords, storedWorkflowView } from "../../queries/stored-run-read.js";
import { executionInstant, recordedSteps, replayPresentation, type runStatePresentation, type StepPresentation } from "../run-state-presentation.js";
import type { QueueProjectionReadDeps } from "./projection-types.js";

type Pipeline = QueueSurfaceWire["pipeline"];
type PipelineStep = Pipeline[number];
type TimelineCategory = ReturnType<typeof projectRunTimeline>[number];
type Measure = { durationMs?: number; executions?: number };

function stepState(span: StepPresentation | undefined): "pending" | TaskExecutionState {
  return span === undefined ? "pending" : taskStateOf(span.outcome);
}

function collectSteps(steps: readonly StepPresentation[]) {
  const spanByNode = new Map<string, StepPresentation>();
  const executionsByNode = new Map<string, StepPresentation[]>();
  for (const span of steps) {
    const nodeId = nodeIdOfTaskSpanPath(span.spanPath);
    const known = nodeId === undefined ? undefined : spanByNode.get(nodeId);
    if (nodeId !== undefined && (known === undefined || executionInstant(span) >= executionInstant(known))) spanByNode.set(nodeId, span);
    const key = nodeId ?? span.name;
    const bucket = executionsByNode.get(key);
    if (bucket === undefined) executionsByNode.set(key, [span]);
    else bucket.push(span);
  }
  return { spanByNode, executionsByNode };
}

function measureExecutions(executions: readonly StepPresentation[]): Measure {
  let ms = 0;
  let measured = false;
  for (const span of executions) {
    if (span.startedAt === undefined || span.endedAt === undefined) continue;
    const started = Date.parse(span.startedAt);
    const ended = Date.parse(span.endedAt);
    if (!Number.isFinite(started) || !Number.isFinite(ended) || ended < started) continue;
    ms += ended - started;
    measured = true;
  }
  return {
    ...(measured ? { durationMs: ms } : {}),
    ...(executions.length >= 2 ? { executions: executions.length } : {}),
  };
}

function observedPipeline(
  steps: readonly StepPresentation[], resolveOwner: ReturnType<typeof runTimelineOwnerResolver>, measure: (nodeId: string) => Measure,
): Pipeline {
  const observed = new Map<string, { label: string; span: StepPresentation }>();
  for (const span of steps) {
    const nodeId = nodeIdOfTaskSpanPath(span.spanPath) ?? span.name;
    if (resolveOwner(nodeId).kind === "unowned-reference") continue;
    observed.set(nodeId, { label: span.name, span });
  }
  return [...observed].map(([id, { label, span }]) => {
    const { durationMs, executions } = measure(id);
    return {
      id,
      label,
      state: stepState(span),
      ...(durationMs === undefined ? {} : { durationSec: Math.round(durationMs / 1000) }),
      ...(executions === undefined ? {} : { executions }),
    };
  });
}

function projectCategory(input: Readonly<{
  category: TimelineCategory;
  openGates: ReadonlySet<string>;
  resolvedGates: ReadonlySet<string>;
  spanByNode: ReadonlyMap<string, StepPresentation>;
  measure: (nodeId: string) => Measure;
  replayed: (nodeId: string) => boolean;
  position: RunPosition;
}>): PipelineStep {
  const { category, openGates, resolvedGates, spanByNode, measure, replayed, position } = input;
  const members = category.nodes.filter(({ id }) =>
    referenceComparisonForGate(id) === undefined || openGates.has(id) || resolvedGates.has(id) || spanByNode.get(id)?.outcome === "skipped");
  const states = members.map(({ id }) => {
    if (openGates.has(id)) return "blocked";
    const span = spanByNode.get(id);
    if (span !== undefined) return stepStateAt(stepState(span), id, position);
    return resolvedGates.has(id) || replayed(id) ? "done" : "pending";
  });
  const measurements = members.map(({ id }) => measure(id));
  const measured = measurements.filter((entry) => entry.durationMs !== undefined);
  const executionCounts = measurements.flatMap((entry) => entry.executions === undefined ? [] : [entry.executions]);
  const executions = executionCounts.length === 0 ? undefined : Math.max(...executionCounts);
  const durationMs = measured.reduce((sum, entry) => {
    if (entry.durationMs === undefined) throw new Error("run-pipeline: measured duration is unavailable");
    return sum + entry.durationMs;
  }, 0);
  return {
    id: String(category.key),
    label: category.label,
    state: stageStateAt(category, states, position),
    ...(measured.length > 0 ? { durationSec: Math.round(durationMs / 1000) } : {}),
    ...(executions === undefined ? {} : { executions }),
  };
}

export function projectQueuePipeline(input: Readonly<{
  run: RunRecord;
  state: ReturnType<typeof runStatePresentation>;
  wait: DelegationWaitState | null | undefined;
  descriptors: QueueProjectionReadDeps["descriptors"];
  authority: Pick<QueueProjectionReadDeps["authority"], "listGateResults" | "readRunResult" | "readReplayEvent" | "listCheckpoints">;
}>): Pipeline {
  const { run, state, wait, descriptors } = input;
  if (state.revision === 0) return [];
  const { workflow, attempt } = run.envelope;
  const openGates = new Set<string>(run.lifecycle.state === "parked-gate" ? [run.lifecycle.gateId] : []);
  const descriptor = descriptors.resolve(workflow);
  const answers = readStoredGateRecords(input, run, storedWorkflowView(() => descriptor, workflow));
  const resolvedGates = new Set<string>(answers.map(result => result.gateId));
  const steps = state.steps.filter(span => span.attempt === attempt);
  const { spanByNode, executionsByNode } = collectSteps(steps);
  const measure = (nodeId: string): Measure => measureExecutions(executionsByNode.get(nodeId) ?? []);
  const resolveOwner = runTimelineOwnerResolver();
  if (descriptor === undefined) return observedPipeline(steps, resolveOwner, measure);
  const recorded = hasRunDescriptorDrift(run, descriptor) ? [
    ...Array.from(spanByNode, ([id, span]) => ({ id, label: span.name })),
    ...Array.from(new Set([...openGates, ...resolvedGates]), id => ({ id, label: id })),
  ] : [];
  const source = replayPresentation(run, input.authority, () =>
    input.authority.listCheckpoints(run.envelope.workflow, run.envelope.itemId, run.envelope.runId));
  const replayed = (id: string) => source(id) !== undefined;
  const timeline = projectRunTimeline(descriptor, recorded);
  const position = runPositionOf(run.lifecycle, wait, timeline,
    recordedSteps(state.steps, attempt, answers.map(({ gateId, resolvedAt }) => ({ nodeId: gateId, at: resolvedAt }))));
  return timeline.map(category => projectCategory({ category, openGates, resolvedGates, spanByNode, measure, replayed, position }));
}
