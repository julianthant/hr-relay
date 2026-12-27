import { useContext } from "react";
import { formatDuration } from "../../../lib/date-format.js";
import { ServedClockContext, useClockView } from "../../../state/served-clock.js";
import { elapsedSecondsBetween } from "../../shared/status/format.js";
import type { LogEntry, LogStep } from "./log-feed-model.js";
import type { LogTimelineStage } from "./log-timeline-model.js";

export type ClaimedLogView = Readonly<{ steps: readonly LogStep[]; timeline: readonly LogTimelineStage[] }>;

export function useDuoElapsed(stage: LogTimelineStage) {
  const wait = stage.state === "waiting" ? stage.duoWait : undefined;
  const clock = useContext(ServedClockContext);
  return useClockView(wait && clock, wait?.nowIso ?? "", now =>
    wait && formatDuration(Math.max(0, elapsedSecondsBetween(wait.since, now))));
}

const isRunningNote = (entry: LogEntry): boolean => entry.kind === "note" && entry.state === "active";

export function claimedLogView(view: ClaimedLogView, claim: Readonly<{
  time: string;
  duo?: Readonly<{ system: string; since: string; nowIso: string }>;
}>): ClaimedLogView {
  const { duo } = claim;
  const first = view.timeline[0];
  const steps = view.steps.length > 0 || first === undefined ? view.steps
    : [{ id: `claimed-${first.id}`, time: claim.time, title: first.label, ...(first.system === undefined ? {} : { system: first.system }), entries: [] }];
  const stage = view.timeline.findIndex(candidate => candidate.state === "active");
  const current = stage >= 0 ? stage : view.timeline.findIndex(candidate => candidate.state === "pending");
  const timeline = view.timeline.map((candidate, index): LogTimelineStage => index !== current ? candidate
    : duo === undefined ? { ...candidate, state: "active" }
      : { ...candidate, state: "waiting", statusLabel: "Duo", duoWait: duo });
  if (duo === undefined) return { steps, timeline };
  const running = steps.findLastIndex(step => step.entries.some(isRunningNote));
  const at = running >= 0 ? running : steps.length - 1;
  const target = steps[at];
  if (target === undefined) return { steps, timeline };
  const line: LogEntry = { kind: "note", id: `${target.id}-duo`, time: target.time, message: `Approve the Duo push on your phone to sign in to ${duo.system}.` };
  return {
    steps: steps.map((step, index) => index === at ? { ...step, entries: [line, ...step.entries.filter(entry => !isRunningNote(entry))] } : step),
    timeline,
  };
}
