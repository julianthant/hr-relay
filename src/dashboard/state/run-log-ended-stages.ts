import { previewStageState } from "../surfaces/run-detail/logs/dry-run-preview-model.js";
import type { LogTimelineStage, LogTimelineSubstep } from "../surfaces/run-detail/logs/log-timeline-model.js";
import type { NotePage } from "../surfaces/run-detail/logs-model.js";
import type { TimelineCategory } from "./run-log-identity.js";
import { hasRecord, unrecordedSubstep } from "./run-log-passed-stages.js";

type Preview = NotePage["dryRunPreview"];
type PreviewLabel = "Previewed" | "Already present";
type PreviewStage = Extract<Preview, { state: "available" }>["stages"][number];

function exactPreviewLabel(stage: PreviewStage): PreviewLabel | undefined {
  if (stage.state !== "exercised") return undefined;
  const existing = previewStageState({ state: stage.state, detail: stage.detail }) === "done";
  if (stage.submitNotClicked === true) return existing ? undefined : "Previewed";
  return existing ? "Already present" : undefined;
}

function previewLabels(preview: Preview) {
  const labels = new Map<string, PreviewLabel | undefined>();
  if (preview?.state !== "available") return labels;
  for (const stage of preview.stages) {
    labels.set(stage.id, labels.has(stage.id) ? undefined : exactPreviewLabel(stage));
  }
  return labels;
}

function endedSubstep(step: LogTimelineSubstep, label: PreviewLabel | undefined, reached: boolean): LogTimelineSubstep {
  if (step.statusLabel !== undefined) return step;
  if (label !== undefined && step.state === "completed") return { ...step, statusLabel: label };
  if (step.state !== "active" && step.state !== "pending") return step;
  if (label !== undefined) return { ...step, state: "unrecorded", statusLabel: label };
  return step.state === "active" || reached ? unrecordedSubstep(step) : step;
}

function endedStage(stage: LogTimelineStage, labels: ReturnType<typeof previewLabels>): LogTimelineStage {
  if (stage.statusLabel !== undefined) return stage;
  const open = stage.state === "active" || stage.state === "pending";
  const recorded = stage.substeps.some(hasRecord) || stage.durationLabel !== undefined || stage.time !== undefined;
  const reached = open && (recorded || stage.state === "active");
  const substeps = stage.substeps.map(step => endedSubstep(step, labels.get(step.id), reached));
  if (!open || !reached && substeps.every(step => step.state === "pending")) return { ...stage, substeps };
  const explicit = new Set(substeps.flatMap(step => {
    const label = labels.get(step.id);
    return label !== undefined && step.statusLabel === label ? [label] : [];
  }));
  const [label] = explicit;
  const unresolved = substeps.some(step => step.state === "pending" || step.state === "unrecorded" && step.statusLabel !== labels.get(step.id));
  const statusLabel = explicit.size === 1 && !unresolved ? label : recorded || explicit.size > 0 ? "Partly recorded" : "Not recorded";
  return { ...stage, state: "unrecorded", statusLabel, substeps };
}

export function endedStages(stages: readonly LogTimelineStage[], categories: readonly TimelineCategory[], preview: Preview): readonly LogTimelineStage[] {
  const labels = previewLabels(preview);
  for (const category of categories) {
    for (const member of category.members) {
      if (member.nodeId !== undefined && member.additionalNodeIds?.length) labels.delete(member.nodeId);
    }
  }
  return stages.map(stage => endedStage(stage, labels));
}
