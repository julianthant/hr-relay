import type { LogRowWire, NativeRunEventWire, RunDetailSectionResponse } from "../../models/dashboard/run-detail.js";
import { previewStageState } from "../surfaces/run-detail/logs/dry-run-preview-model.js";
import type { LogTimelineStage, LogTimelineSubstep } from "../surfaces/run-detail/logs/log-timeline-model.js";
import type { NotePage } from "../surfaces/run-detail/logs-model.js";
import type { RunLogSnapshot, TimelineCategory } from "./run-log-identity.js";
import { hasRecord, unrecordedSubstep } from "./run-log-passed-stages.js";

type Preview = NotePage["dryRunPreview"];
type PreviewLabel = "Previewed" | "Already present";
type PreviewStage = Extract<Preview, { state: "available" }>["stages"][number];
type CurrentNodes = ReadonlySet<string>;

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

function decisionIdentities(section: RunDetailSectionResponse): readonly (NativeRunEventWire | undefined)[] {
  if (section.section === "parked-write") return [section.payload.native];
  if (section.section === "failure" && section.payload.state === "available") return [section.payload.value.native];
  if (section.section === "workbook-writes") return [
    ...section.payload.operations.map(operation => operation.native),
    ...(section.payload.referenceChoices ?? []).map(choice => choice.native),
  ];
  return [];
}

function recordedNodes({ detail, sections }: RunLogSnapshot, rows: readonly LogRowWire[]): CurrentNodes {
  const attempt = detail.header.attempt;
  const identities = [
    ...detail.timeline.events.filter(event => event.state !== "pending").map(event => event.native),
    ...rows.map(row => row.native),
    ...sections.flatMap(decisionIdentities),
  ];
  return new Set(identities.flatMap(native => native?.attempt === attempt && native.nodeId !== undefined ? [native.nodeId] : []));
}

function recordedMembers(category: TimelineCategory, current: CurrentNodes): CurrentNodes {
  return new Set(category.members.flatMap(member => {
    const { nodeId, additionalNodeIds } = member;
    if (nodeId === undefined) return [];
    return current.has(nodeId) || additionalNodeIds?.some(node => current.has(node)) ? [nodeId] : [];
  }));
}

function stageHasRecord(stage: LogTimelineStage, members: CurrentNodes): boolean {
  return members.size > 0 || stage.durationLabel !== undefined || stage.substeps.some(hasRecord);
}

function failureSubsteps(stage: LogTimelineStage, members: CurrentNodes): readonly LogTimelineSubstep[] {
  const firstFailure = stage.substeps.findIndex(step => step.state === "failed");
  if (firstFailure === -1) return stage.substeps;
  return stage.substeps.map((step, index) => index > firstFailure && !hasRecord(step) && !members.has(step.id)
    ? { ...step, statusLabel: "Not reached" } : step);
}

function failedStageLabels(stages: readonly LogTimelineStage[], evidence: readonly CurrentNodes[]): readonly LogTimelineStage[] {
  const firstFailure = stages.findIndex(stage => stage.state === "failed");
  if (firstFailure === -1) return stages;
  return stages.map((stage, index) => {
    if (stage.state === "failed") return { ...stage, substeps: failureSubsteps(stage, evidence[index]) };
    if (index <= firstFailure || stage.state !== "pending" || stageHasRecord(stage, evidence[index])) return stage;
    return { ...stage, statusLabel: "Not reached", substeps: stage.substeps.map(step => ({ ...step, statusLabel: "Not reached" })) };
  });
}

function endedSubstep(step: LogTimelineSubstep, label: PreviewLabel | undefined, recorded: boolean, reached: boolean): LogTimelineSubstep {
  if (step.statusLabel !== undefined) return step;
  if (step.state === "waiting") return { ...step, state: "unrecorded", statusLabel: "Partly recorded" };
  if (label !== undefined && step.state === "completed") return { ...step, statusLabel: label };
  if (step.state !== "active" && step.state !== "pending") return step;
  if (label !== undefined || recorded) return { ...step, state: "unrecorded", statusLabel: label ?? "Partly recorded" };
  return reached || hasRecord(step) ? unrecordedSubstep(step) : step;
}

function endedStage(stage: LogTimelineStage, members: CurrentNodes, labels: ReturnType<typeof previewLabels>): LogTimelineStage {
  if (stage.statusLabel !== undefined) return stage;
  const started = stage.state === "active" || stage.state === "waiting";
  const open = started || stage.state === "pending";
  const recorded = stageHasRecord(stage, members);
  const reached = started || open && recorded;
  const substeps = stage.substeps.map(step => endedSubstep(step, labels.get(step.id), members.has(step.id), reached));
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

export function recordedStages(stages: readonly LogTimelineStage[], categories: readonly TimelineCategory[],
  snapshot: RunLogSnapshot, rows: readonly LogRowWire[]): readonly LogTimelineStage[] {
  const { outcome, header } = snapshot.detail;
  if (outcome.state !== "terminal" && header.status !== "failed") return stages;
  const current = recordedNodes(snapshot, rows);
  const evidence = categories.map(category => recordedMembers(category, current));
  const failed = header.status === "failed" ? failedStageLabels(stages, evidence) : stages;
  if (outcome.state !== "terminal") return failed;
  const labels = previewLabels(outcome.rehearsal === true ? snapshot.logs.dryRunPreview : undefined);
  for (const category of categories) {
    for (const { nodeId, additionalNodeIds, state, replayedFrom } of category.members) {
      if (nodeId !== undefined && (additionalNodeIds?.length || state === "replayed" || replayedFrom !== undefined)) labels.delete(nodeId);
    }
  }
  return failed.map((stage, index) => endedStage(stage, evidence[index], labels));
}
