import type { RunDetailWire } from "../../models/dashboard/run-detail.js";
import { previewCoverage, type ServedPreviewStage } from "../surfaces/run-detail/logs/dry-run-preview-model.js";
import type { LogTimelineStage, LogTimelineSubstep } from "../surfaces/run-detail/logs/log-timeline-model.js";
import type { NotePage } from "../surfaces/run-detail/logs-model.js";

type EndedRun = Readonly<{
  detail: Pick<RunDetailWire, "header" | "outcome">;
  preview: NotePage["dryRunPreview"];
}>;
type MemberLabel = (step: LogTimelineSubstep) => string;

const PREVIEW_LABEL = { previewed: "Previewed", "already-present": "Already present", "not-run": "Not run", unrecorded: "Not recorded" } as const;

function recordLabel(step: LogTimelineSubstep): string {
  return step.durationLabel === undefined ? "Not recorded" : "Partly recorded";
}

function memberLabels({ detail, preview }: EndedRun): MemberLabel {
  if (detail.outcome.state !== "terminal" || detail.outcome.rehearsal !== true) {
    return recordLabel;
  }
  const previews = new Map<string, ServedPreviewStage>(preview?.state === "available" ? preview.stages.map(stage => [stage.id, stage]) : []);
  return step => {
    const served = previews.get(step.id);
    if (served === undefined) return recordLabel(step);
    return step.durationLabel === undefined ? PREVIEW_LABEL[previewCoverage(served)] : "Partly run";
  };
}

function stageLabel(substeps: readonly LogTimelineSubstep[]): string {
  const open = new Set(substeps.flatMap(step => step.state === "pending" ? [step.statusLabel] : []));
  const done = substeps.some(step => step.state === "completed");
  const previewed = open.has("Previewed"), present = open.has("Already present");
  const settled = [...open].every(label => label === "Previewed" || label === "Already present");
  if (settled && open.size > 0) return previewed ? "Previewed" : "Already present";
  const partly = done || previewed || present || open.has("Partly run") || open.has("Partly recorded");
  if (open.has("Not recorded") || open.has("Partly recorded")) return partly ? "Partly recorded" : "Not recorded";
  return partly ? "Partly run" : "Not run";
}

function labelPending(stage: LogTimelineStage, labelOf: MemberLabel): readonly LogTimelineSubstep[] {
  return stage.substeps.map(step => step.state === "pending" ? { ...step, statusLabel: labelOf(step) } : step);
}

function endedStage(stage: LogTimelineStage, labelOf: MemberLabel): LogTimelineStage {
  if (stage.state !== "pending") return stage;
  const substeps = labelPending(stage, labelOf);
  const statusLabel = stageLabel(substeps);
  if (statusLabel !== "Not run") return { ...stage, substeps, statusLabel };
  const { time: _time, durationLabel: _durationLabel, ...unrun } = stage;
  return { ...unrun, substeps, statusLabel };
}

function recordsStop(stage: LogTimelineStage): boolean {
  return stage.substeps.some(step => step.state !== "pending" && step.state !== "completed" && step.state !== "skipped");
}

function stoppedStage(stage: LogTimelineStage, labelOf: MemberLabel): LogTimelineStage {
  if (!recordsStop(stage)) return { ...stage, substeps: labelPending(stage, labelOf) };
  const last = stage.substeps.findLastIndex(step => step.state !== "pending");
  return { ...stage, substeps: stage.substeps.map((step, index) => index > last ? { ...step, statusLabel: "Not reached" } : step) };
}

function unreachedStage(stage: LogTimelineStage): LogTimelineStage {
  return { ...stage, statusLabel: "Not reached", substeps: stage.substeps.map(step => ({ ...step, statusLabel: "Not reached" })) };
}

export function endedTimeline(stages: readonly LogTimelineStage[], run: EndedRun): readonly LogTimelineStage[] {
  const { header, outcome } = run.detail;
  if (outcome.state !== "terminal") return stages;
  const labelOf = memberLabels(run);
  const stopped = header.status === "failed" || header.status === "cancelled" ? header.status : undefined;
  const last = stages.findLastIndex(stage => stage.state !== "pending" || stage.substeps.some(step => step.state !== "pending"));
  const stoppedAtLast = stopped !== undefined && stages[last]?.state === stopped && recordsStop(stages[last]);
  return stages.map((stage, index) => {
    if (stoppedAtLast && index > last) return unreachedStage(stage);
    return stopped !== undefined && stage.state === stopped ? stoppedStage(stage, labelOf) : endedStage(stage, labelOf);
  });
}
