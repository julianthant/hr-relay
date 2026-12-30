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

function newestStageIndex(stages: readonly LogTimelineStage[], { header, timeline }: RunPosition): number {
  const historical = stages.slice(-1).find(stage => HISTORICAL_STEPS_KEY.test(stage.id))?.id;
  const newest = timeline.events.filter(event => requireNative(event.native).attempt === header.attempt && event.categoryKey !== historical)
    .toSorted((left, right) => requireNative(left.native).order - requireNative(right.native).order).at(-1);
  return stages.findIndex(stage => stage.id === newest?.categoryKey);
}

function passedStage(stage: LogTimelineStage): LogTimelineStage {
  return { ...stage, state: "unrecorded", statusLabel: recordLabel(stage.substeps.some(hasRecord)),
    substeps: stage.substeps.map((step): LogTimelineSubstep => isOpen(step)
      ? { ...step, state: "unrecorded", statusLabel: recordLabel(hasRecord(step)) } : step) };
}

export function passedStages(stages: readonly LogTimelineStage[], run: RunPosition): readonly LogTimelineStage[] {
  if (run.outcome.state === "terminal") return stages;
  const waiting = new Set(run.timeline.steps?.filter(waitsOnChildRuns).map(step => step.key));
  const newest = waiting.size > 0 ? stages.length : newestStageIndex(stages, run);
  return stages.map((stage, index) => index < newest && stage.state === "active" && !waiting.has(stage.id) ? passedStage(stage) : stage);
}
