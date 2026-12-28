import type { RunDetailWire } from "../../models/dashboard/run-detail.js";
import { previewCoverage, type ServedPreviewStage } from "../surfaces/run-detail/logs/dry-run-preview-model.js";
import type { LogTimelineStage, LogTimelineSubstep } from "../surfaces/run-detail/logs/log-timeline-model.js";
import type { NotePage } from "../surfaces/run-detail/logs-model.js";
import { requireNative, type TimelineEvent } from "./run-log-identity.js";

type EndedRun = Readonly<{
  detail: Pick<RunDetailWire, "header" | "outcome" | "timeline">;
  preview: NotePage["dryRunPreview"];
}>;
type MemberLabel = (step: LogTimelineSubstep) => string;

const PREVIEW_LABEL = { previewed: "Previewed", "already-present": "Already present", "not-run": "Not run", unrecorded: "Not recorded" } as const;
const SAVE_ROLES: readonly string[] = ["probe", "prepare", "commit", "verify"];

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

function closeOpen(substeps: readonly LogTimelineSubstep[], labelOf: MemberLabel): readonly LogTimelineSubstep[] {
  return substeps.map((step): LogTimelineSubstep => {
    if (step.state !== "active") return step;
    const label = labelOf(step);
    return { ...step, state: "pending", statusLabel: label === "Not run" ? "Not recorded" : label };
  });
}

function labelUnfinished(stage: LogTimelineStage, labelOf: MemberLabel): readonly LogTimelineSubstep[] {
  return closeOpen(stage.substeps.map(step => step.state === "pending" ? { ...step, statusLabel: labelOf(step) } : step), labelOf);
}

function endedStage(stage: LogTimelineStage, labelOf: MemberLabel): LogTimelineStage {
  if (stage.state !== "pending" && stage.state !== "active") return { ...stage, substeps: closeOpen(stage.substeps, labelOf) };
  const substeps = labelUnfinished(stage, labelOf);
  const statusLabel = stageLabel(substeps);
  if (statusLabel !== "Not run") return { ...stage, state: "pending", substeps, statusLabel };
  const { time: _time, durationLabel: _durationLabel, ...unrun } = stage;
  return { ...unrun, substeps, statusLabel };
}

function saveRole(event: TimelineEvent): number {
  const role = /\/(?:reuse-)?(probe|prepare|commit|verify)#\d+$/u.exec(event.native?.spanPath ?? "")?.[1];
  return role === undefined ? -1 : SAVE_ROLES.indexOf(role);
}

function heldRunHere(event: TimelineEvent, next: TimelineEvent | undefined): boolean {
  const role = saveRole(event);
  if (event.native?.spanPath === undefined || role >= SAVE_ROLES.indexOf("commit")) return false;
  if (event.state === "failed" || event.state === "cancelled") return true;
  return next === undefined ? event.state === "blocked" : event.state === "done" && role >= 0 && saveRole(next) > role;
}

function provesStop(stage: LogTimelineStage, { header, timeline }: EndedRun["detail"]): boolean {
  const events = [...timeline.events].sort((a, b) => requireNative(a.native).order - requireNative(b.native).order);
  const stop = events.at(-1)?.native;
  if (stop?.nodeId === undefined || stop.attempt !== header.attempt) return false;
  const { nodeId } = stop;
  const members = timeline.steps?.find(step => step.key === stage.id)?.members ?? [];
  const stopped = members.find(member => member.nodeId === nodeId || member.additionalNodeIds?.includes(nodeId));
  if (stopped === undefined || stopped.state === "done") return false;
  const visits = events.filter(event => event.native?.nodeId === nodeId);
  return visits.every((event, index) => heldRunHere(event, visits[index + 1]));
}

function stoppedStage(stage: LogTimelineStage, labelOf: MemberLabel, proven: boolean): LogTimelineStage {
  if (!proven) return { ...stage, substeps: labelUnfinished(stage, labelOf) };
  const last = stage.substeps.findLastIndex(step => step.state !== "pending");
  const reached = stage.substeps.map((step, index) => index > last ? { ...step, statusLabel: "Not reached" } : step);
  return { ...stage, substeps: closeOpen(reached, labelOf) };
}

function unreachedStage(stage: LogTimelineStage): LogTimelineStage {
  return { ...stage, statusLabel: "Not reached", substeps: stage.substeps.map(step => ({ ...step, statusLabel: "Not reached" })) };
}

type Visit = Readonly<{ stepId: string | undefined; attempt: number; order: number; ran: boolean; open: boolean }>;
type Steps = readonly LogTimelineSubstep[];

function visitsOf({ timeline }: EndedRun["detail"]): readonly Visit[] {
  const members = timeline.steps?.flatMap(step => step.members) ?? [];
  return timeline.events.map(event => {
    const { nodeId, attempt, order } = requireNative(event.native);
    const owner = nodeId === undefined ? undefined : members.find(member => member.nodeId === nodeId || member.additionalNodeIds?.includes(nodeId));
    return { stepId: owner?.nodeId, attempt, order, ran: event.state !== "skipped", open: event.state === "active" || event.state === "blocked" };
  });
}

function visitedAfter(visits: readonly Visit[], steps: Steps): Readonly<{ later: (others: Steps) => boolean; repeated: (others: Steps) => boolean }> {
  const last = visits.findLast(visit => steps.some(step => step.id === visit.stepId))?.order ?? Infinity;
  const ranAfter = (step: LogTimelineSubstep) => visits.some(visit => visit.ran && visit.order > last && visit.stepId === step.id);
  const seenBefore = (step: LogTimelineSubstep) => visits.some(visit => visit.order < last && visit.stepId === step.id);
  return { later: others => others.some(ranAfter), repeated: others => others.some(step => seenBefore(step) && ranAfter(step)) };
}

function stageIsOver(visits: readonly Visit[], { substeps }: LogTimelineStage, before: Steps, later: Steps): boolean {
  const after = visitedAfter(visits, substeps);
  if (after.later(later)) return true;
  const mayStillWait = substeps.some(step => step.state === "pending") && visits.at(-1)?.open !== true;
  return !mayStillWait && after.repeated(before);
}

function waitsOnChildRuns(stage: LogTimelineStage): boolean {
  if (stage.state === "waiting") return !stage.substeps.some(step => step.state === "waiting");
  return stage.state !== "pending" && stage.substeps.length > 0 && stage.substeps.every(step => step.state === "pending");
}

function leftStage(stage: LogTimelineStage, visits: readonly Visit[], laterStages: readonly LogTimelineStage[]): LogTimelineStage {
  const later = laterStages.flatMap(({ substeps }) => substeps);
  const ran = (step: LogTimelineSubstep) => visits.some(visit => visit.ran && visit.stepId === step.id);
  const lost = (step: LogTimelineSubstep) => visits.findLast(visit => visit.stepId === step.id)?.open === true;
  const left = stage.state === "pending" && stage.statusLabel === undefined;
  const recorded = left && stage.substeps.some(step => step.state !== "pending" || ran(step));
  const passedOver = left && !recorded && (later.some(ran) || laterStages.some(({ state }) => state === "active" || state === "waiting"));
  const substeps = stage.substeps.map((step, position) => {
    if (step.state !== "pending" || step.statusLabel !== undefined) return step;
    const passed = recorded && [...stage.substeps.slice(position + 1), ...later].some(ran);
    return passedOver || passed || lost(step) ? { ...step, statusLabel: recordLabel(step) } : step;
  });
  if (!left || !substeps.some(step => step.statusLabel !== undefined || ran(step))) return { ...stage, substeps };
  const partly = substeps.some(step => step.state === "completed" || step.statusLabel === "Partly recorded");
  return { ...stage, substeps, statusLabel: partly ? "Partly recorded" : "Not recorded" };
}

function runningTimeline(stages: readonly LogTimelineStage[], detail: EndedRun["detail"]): readonly LogTimelineStage[] {
  const passed = passedTimeline(stages, detail);
  if (detail.header.status === "interrupted") return passed;
  const visits = visitsOf(detail).filter(visit => visit.attempt === detail.header.attempt).toSorted((a, b) => a.order - b.order);
  return passed.map((stage, index) => leftStage(stage, visits, passed.slice(index + 1)));
}

export function lostEndNodes(stages: readonly LogTimelineStage[], { outcome, timeline }: EndedRun["detail"]): ReadonlySet<string> {
  if (outcome.state === "terminal") return new Set();
  const over = new Set(stages.flatMap(({ substeps }) => substeps.flatMap(step => step.statusLabel === undefined ? [] : [step.id])));
  const members = timeline.steps?.flatMap(step => step.members) ?? [];
  return new Set(members.flatMap(({ nodeId, additionalNodeIds = [] }) => nodeId !== undefined && over.has(nodeId) ? [nodeId, ...additionalNodeIds] : []));
}

function passedTimeline(stages: readonly LogTimelineStage[], detail: EndedRun["detail"]): readonly LogTimelineStage[] {
  const visits = visitsOf(detail).toSorted((a, b) => a.order - b.order);
  return stages.map((stage, index) => {
    const before = stages.slice(0, index).flatMap(({ substeps }) => substeps);
    const later = stages.slice(index + 1).flatMap(({ substeps }) => substeps);
    const waiting = stages.slice(index).some(waitsOnChildRuns);
    const substeps = stage.substeps.flatMap((step, position) => {
      const after = visitedAfter(visits, [step]);
      const over = waiting || after.later([...stage.substeps.slice(position + 1), ...later]) || after.repeated([...before, ...stage.substeps.slice(0, position)]);
      return over ? closeOpen([step], recordLabel) : [step];
    });
    if (substeps.every((step, position) => step === stage.substeps[position])) return stage;
    if (stage.state !== "active" || !(waiting || stageIsOver(visits, stage, before, later))) return { ...stage, substeps };
    return { ...stage, state: "pending", substeps, statusLabel: stageLabel(substeps) };
  });
}

export function endedTimeline(stages: readonly LogTimelineStage[], run: EndedRun): readonly LogTimelineStage[] {
  const { header, outcome } = run.detail;
  if (outcome.state !== "terminal") return runningTimeline(stages, run.detail);
  const labelOf = memberLabels(run);
  const stopped = header.status === "failed" || header.status === "cancelled" ? header.status : undefined;
  const last = stages.findLastIndex(stage => stage.state !== "pending" || stage.substeps.some(step => step.state !== "pending"));
  const stoppedAtLast = stopped !== undefined && stages[last]?.state === stopped && provesStop(stages[last], run.detail);
  return stages.map((stage, index) => {
    if (stoppedAtLast && index > last) return unreachedStage(stage);
    return stopped !== undefined && stage.state === stopped ? stoppedStage(stage, labelOf, stoppedAtLast && index === last) : endedStage(stage, labelOf);
  });
}
