import type { LogEntry, LogStep } from "./log-feed-model.js";
import type { LogTimelineStage } from "./log-timeline-model.js";

export type ClaimedLogView = Readonly<{ steps: readonly LogStep[]; timeline: readonly LogTimelineStage[]; waitStepId?: string }>;

const isRunningNote = (entry: LogEntry): boolean => entry.kind === "note" && entry.state === "active";

/** A claimed run shows its planned timeline and the first step's heading before any step logs; a Duo wait takes the running step's place in the time column, its line and its bar. */
export function claimedLogView(view: Readonly<{ steps: readonly LogStep[]; timeline: readonly LogTimelineStage[] }>, claim: Readonly<{ time: string; duoSystem?: string }>): ClaimedLogView {
  const first = view.timeline[0];
  const steps = view.steps.length > 0 || first === undefined ? view.steps
    : [{ id: `claimed-${first.id}`, time: claim.time, title: first.label, ...(first.system === undefined ? {} : { system: first.system }), entries: [] }];
  const stage = view.timeline.findIndex(candidate => candidate.state === "active");
  const current = stage >= 0 ? stage : view.timeline.findIndex(candidate => candidate.state === "pending");
  const timeline = view.timeline.map((candidate, index) => index !== current ? candidate
    : { ...candidate, state: claim.duoSystem === undefined ? "active" as const : "waiting" as const, ...(claim.duoSystem === undefined ? {} : { statusLabel: "Duo" }) });
  if (claim.duoSystem === undefined) return { steps, timeline };
  const running = steps.findLastIndex(step => step.entries.some(isRunningNote));
  const at = running >= 0 ? running : steps.length - 1;
  const target = steps[at];
  if (target === undefined) return { steps, timeline };
  const line: LogEntry = { kind: "note", id: `${target.id}-duo`, time: target.time, message: `Approve the Duo push on your phone to sign in to ${claim.duoSystem}.` };
  return {
    steps: steps.map((step, index) => index === at ? { ...step, entries: [line, ...step.entries.filter(entry => !isRunningNote(entry))] } : step),
    timeline,
    waitStepId: target.id,
  };
}
