import type { RunDetailWire } from "../../models/dashboard/run-detail.js";
import { foldCategoryState } from "../../rules/runs/run-status.js";
import type { LogTimelineStage, LogTimelineSubstep } from "../surfaces/run-detail/logs/log-timeline-model.js";
import { requireNative, type TimelineCategory } from "./run-log-identity.js";

type RunPosition = Pick<RunDetailWire, "header" | "outcome" | "timeline">;

const HISTORICAL_STEPS_KEY = /^historical-steps(?:-\d+)?$/u;

const isOpen = (step: LogTimelineSubstep): boolean => step.state === "pending" || step.state === "active";
const hasRecord = (step: LogTimelineSubstep): boolean => step.state !== "pending" || step.durationLabel !== undefined;
const recordLabel = (recorded: boolean): string => recorded ? "Partly recorded" : "Not recorded";

function waitsOnChildRuns({ state, members }: TimelineCategory): boolean {
  if (state !== "active" && state !== "blocked") return false;
  const states = members.map(member => member.state === "pending" && member.durationSec !== undefined ? "active" : member.state);
  return foldCategoryState(states, false) !== state;
}

function currentStageId(stages: readonly LogTimelineStage[], { header, timeline }: RunPosition): string | undefined {
  const waiting = timeline.steps?.find(waitsOnChildRuns);
  if (waiting !== undefined) return waiting.key;
  const historical = stages.slice(-1).find(stage => HISTORICAL_STEPS_KEY.test(stage.id))?.id;
  const newest = timeline.events.filter(event => requireNative(event.native).attempt === header.attempt && event.categoryKey !== historical)
    .toSorted((left, right) => requireNative(left.native).order - requireNative(right.native).order).at(-1);
  const reached = stages.findIndex(stage => stage.id === newest?.categoryKey);
  if (reached >= 0 && (newest?.state === "active" || stages[reached].state === "waiting")) return stages[reached].id;
  const active = stages.filter(stage => stage.state === "active");
  if (active.length === 1 && active[0].id === historical) return historical;
  return stages.findLast((stage, index) => index >= reached && stage.state === "active" && stage.id !== historical)?.id;
}

function passedSubstep(step: LogTimelineSubstep): LogTimelineSubstep {
  return isOpen(step) ? { ...step, state: "unrecorded", statusLabel: recordLabel(hasRecord(step)) } : step;
}

function passedStage(stage: LogTimelineStage): LogTimelineStage {
  return { ...stage, state: "unrecorded", statusLabel: recordLabel(stage.substeps.some(hasRecord)),
    substeps: stage.substeps.map(passedSubstep) };
}

function parkedStage(stage: LogTimelineStage, nodeId: string): LogTimelineStage {
  return { ...stage, state: "parked", substeps: stage.substeps.map((step): LogTimelineSubstep => {
    if (step.state !== "active") return step;
    return step.id === nodeId ? { ...step, state: "parked" } : passedSubstep(step);
  }) };
}

export function passedStages(stages: readonly LogTimelineStage[], run: RunPosition, parkedNodeId?: string): readonly LogTimelineStage[] {
  if (run.outcome.state === "terminal") return stages;
  const parked = stages.find(stage => stage.substeps.some(step => step.id === parkedNodeId));
  if (parked !== undefined && parkedNodeId !== undefined) {
    return stages.map(stage => stage === parked ? parkedStage(stage, parkedNodeId) : stage.state === "active" ? passedStage(stage) : stage);
  }
  const current = currentStageId(stages, run);
  return stages.map(stage => stage.state === "active" && stage.id !== current ? passedStage(stage) : stage);
}
