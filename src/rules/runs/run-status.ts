import type { QueueStatusSchema, QueueSurfaceWire } from "../../models/dashboard/projection.js";
import type { RunRecord } from "../../models/run/record.js";
import type { RunQueuedWire } from "../../models/events/span-wire.js";
import type { DelegationWaitState } from "../../models/run/summary.js";
import type { z } from "zod";

export type RunQueueStatus = z.infer<typeof QueueStatusSchema>;


const RUN_OUTCOME_STATUS = {
  done: "done",
  failed: "failed",
  cancelled: "cancelled",
  discarded: "cancelled",
  superseded: "cancelled",
  interrupted: "interrupted",
} as const satisfies Record<string, RunQueueStatus>;


export function deriveRunStatus(authority: Readonly<{ lifecycle: RunRecord["lifecycle"]; cancelRequested?: boolean; delegationWait?: DelegationWaitState | null }>): RunQueueStatus {
  const { lifecycle } = authority;
  if (lifecycle.state === "terminal") return RUN_OUTCOME_STATUS[lifecycle.outcome];
  if (lifecycle.state === "parked-write") return "blocked";
  if (lifecycle.state === "parked-gate") return "awaiting-approval";
  if (lifecycle.state === "queued" && authority.delegationWait != null) {
    return authority.cancelRequested === true ? "cancelling" : authority.delegationWait.state;
  }
  if (lifecycle.state === "claimed" || lifecycle.state === "validating" || lifecycle.state === "running") {
    return authority.cancelRequested === true ? "cancelling" : "running";
  }
  return "queued";
}

export function panelKindOf(shape: RunQueuedWire["shape"], reviewAvailable: boolean): QueueSurfaceWire["panelKind"] {
  if (reviewAvailable) return "review";
  if (shape === "operation") return "group";
  if (shape === "operation-member") return "member";
  return "run";
}

export type TaskSpanOutcome =
  | "done" | "failed" | "cancelled" | "discarded" | "skipped" | "interrupted" | "superseded";

export type TaskExecutionState = "active" | "done" | "failed" | "skipped" | "cancelled" | "blocked";

type PipelineCategoryState = "pending" | TaskExecutionState;
type TimelineCategoryState = PipelineCategoryState | "replayed";

export function foldCategoryState(states: readonly PipelineCategoryState[], runTerminal: boolean): PipelineCategoryState;
export function foldCategoryState(states: readonly TimelineCategoryState[], runTerminal: boolean): TimelineCategoryState;
export function foldCategoryState(states: readonly TimelineCategoryState[], runTerminal: boolean): TimelineCategoryState {
  if (states.includes("failed")) return "failed";
  if (states.includes("blocked")) return "blocked";
  if (states.includes("active")) return "active";
  if (states.includes("cancelled")) return "cancelled";
  if (states.every((state) => state === "pending")) return "pending";
  if (states.every((state) => state === "replayed")) return "replayed";
  if (states.every((state) => state === "done" || state === "skipped" || state === "replayed")) {
    return states.includes("done") ? "done" : states.includes("replayed") ? "replayed" : "skipped";
  }
  return runTerminal ? "pending" : "active";
}

type TimelineStage = Readonly<{ key?: string; nodes: readonly Readonly<{ id: string }>[] }>;

export type RecordedStep = Readonly<{ nodeId: string | undefined; at: string | undefined }>;

export type RunPosition = Readonly<{
  currentNode: string | undefined;
  running: boolean;
  parked: boolean;
  terminal: boolean;
  wait: DelegationWaitState | null | undefined;
}>;

function holdsNode(stage: TimelineStage, nodeId: string): boolean {
  return stage.key === nodeId || stage.nodes.some(node => node.id === nodeId);
}

function storedNodeOf(lifecycle: RunRecord["lifecycle"], wait: RunPosition["wait"]): string | undefined {
  if (lifecycle.state === "running") return lifecycle.currentNodeId;
  if (lifecycle.state === "parked-gate") return lifecycle.gateId;
  return lifecycle.state === "queued" ? wait?.nodeId : undefined;
}

export function latestStep(recorded: readonly RecordedStep[]): string | undefined {
  let latest: RecordedStep | undefined;
  for (const step of recorded) {
    if (step.nodeId !== undefined && step.at !== undefined && step.at >= (latest?.at ?? "")) latest = step;
  }
  return latest?.nodeId;
}

export function runPositionOf(
  lifecycle: RunRecord["lifecycle"], wait: RunPosition["wait"], stages: readonly TimelineStage[], recorded: readonly RecordedStep[],
): RunPosition {
  const candidates = lifecycle.state === "terminal" ? [] : [storedNodeOf(lifecycle, wait), latestStep(recorded)];
  return {
    currentNode: candidates.find(node => node !== undefined && stages.some(stage => holdsNode(stage, node))),
    running: lifecycle.state === "running",
    parked: lifecycle.state === "parked-gate",
    terminal: lifecycle.state === "terminal",
    wait,
  };
}

export function stepStateAt<State extends string>(state: State, nodeId: string, { currentNode }: RunPosition): State | "pending" {
  return state === "active" && currentNode !== undefined && nodeId !== currentNode ? "pending" : state;
}

export function reviewStateAt(nodeId: string, opened: boolean, { currentNode, parked }: RunPosition): "blocked" | undefined {
  if (currentNode === undefined) return opened ? "blocked" : undefined;
  return currentNode === nodeId && (opened || parked) ? "blocked" : undefined;
}

export function stageStateAt(stage: TimelineStage, states: readonly PipelineCategoryState[], position: RunPosition): PipelineCategoryState;
export function stageStateAt(stage: TimelineStage, states: readonly TimelineCategoryState[], position: RunPosition): TimelineCategoryState;
export function stageStateAt(stage: TimelineStage, states: readonly TimelineCategoryState[], position: RunPosition): TimelineCategoryState {
  const { currentNode, running, terminal, wait } = position;
  if (wait != null && holdsNode(stage, wait.nodeId)) return wait.state === "blocked" ? "blocked" : "active";
  if (currentNode === undefined) return foldCategoryState(states, terminal);
  const current = holdsNode(stage, currentNode);
  const state = foldCategoryState(states, !current);
  return current && running && state === "pending" ? "active" : state;
}


const TASK_OUTCOME_STATE = {
  done: "done",
  failed: "failed",
  skipped: "skipped",
  cancelled: "cancelled",
  discarded: "cancelled",
  superseded: "cancelled",
  interrupted: "blocked",
} as const satisfies Record<TaskSpanOutcome, TaskExecutionState>;


export function taskStateOf(outcome: TaskSpanOutcome | undefined): TaskExecutionState {
  return outcome === undefined ? "active" : TASK_OUTCOME_STATE[outcome];
}
