import type { QueueSurfaceWire } from "../../models/dashboard/projection.js";
import type { RunDetailWire } from "../../models/dashboard/run-detail.js";
import { formatTimeWithSeconds } from "../lib/date-format.js";
import type { LogEntry, LogScreenshot, LogStep } from "../surfaces/run-detail/logs/log-feed-model.js";
import type { LogTimelineState } from "../surfaces/run-detail/logs/log-timeline-model.js";
import { SKIP_DETAILS, SYSTEM_NAME } from "../../models/dashboard/status-vocabulary.js";

type TimelineEventState = RunDetailWire["timeline"]["events"][number]["state"];

const TIMELINE_STATE: Record<TimelineEventState, LogTimelineState> = {
  pending: "pending", active: "active", done: "completed", failed: "failed", blocked: "waiting", cancelled: "cancelled", skipped: "skipped",
};

export function timelineState(state: TimelineEventState): LogTimelineState {
  return TIMELINE_STATE[state];
}

export function systemName(system: string | undefined): string | undefined {
  return system === undefined || system === "local" || system === "workflow" ? undefined : new Map<string, string>(Object.entries(SYSTEM_NAME)).get(system) ?? system;
}

export function entryWithSystem(entry: LogEntry, system: string): LogEntry {
  const named = (shots: readonly LogScreenshot[]) => shots.map(shot => shot.system === undefined ? { ...shot, system } : shot);
  if ((entry.kind === "fields" || entry.kind === "click") && entry.screenshots !== undefined) return { ...entry, screenshots: named(entry.screenshots) };
  return entry.kind === "decision" && entry.decision.screenshots !== undefined ? { ...entry, decision: { ...entry.decision, screenshots: named(entry.decision.screenshots) } } : entry;
}

const WRITE_STATE_NOTE = {
  "not-attempted": "No changes were made.", prepared: "A change was prepared but not sent.",
  attempting: "The change may not have been sent.", committed: "The change was saved but not confirmed.",
  verified: "The change was saved and read back.", unknown: "The result is unknown. Check the system before continuing.",
} as const;

export function writeStateNote(state: keyof typeof WRITE_STATE_NOTE): string {
  return WRITE_STATE_NOTE[state];
}

export const reasoned = (text: string, reason: string | undefined): string => {
  const why = reason === undefined ? undefined : operatorActionReason(reason);
  return why === undefined ? text : `${text} · ${why}`;
};

function operatorActionReason(reason: string): string | undefined {
  switch (reason) {
    case "condition-false": case "branch-not-selected": case "operator-asserted": case "step-omitted": return SKIP_DETAILS[reason];
    case "required-evidence-unavailable": return "Required evidence unavailable";
    case "dry-run": return "Dry run";
    case "cancelled": return "Cancelled";
    case "callback-failed": return "Action failed";
    default: return undefined;
  }
}

const SCREENSHOT_REFUSED = "Failure screenshot not taken: ";
const SCREENSHOT_REASON: Readonly<Record<string, string>> = {
  "page-closed": "the page had already closed", "page-changed": "the page changed while it was being captured",
  "secret-controls-present": "the page showed a password or other secret field", "authentication-unverified": "the sign-in could not be confirmed",
  "verification-failed": "the captured page could not be checked", "task-aborted": "the step was stopped first",
  "lease-ended": "the browser had already been released", TimeoutError: "the browser did not respond in time",
  "horizontal-overflow": "the page was wider than the browser could capture", "unpainted-gap": "part of the page could not be scrolled into view",
  "content-bottom-unreached": "the bottom of the page could not be scrolled into view", "band-limit": "the page was too long to capture",
  "pixel-limit": "the page was too large to capture", "observer-unavailable": "the secret-field check stopped working during capture",
};

const SCREENSHOT_STOPPED = "Screenshot capture stopped at ";
const CAPTURE_STAGE: readonly (readonly [string, string])[] = [["final-sign-in-check", "while re-confirming the sign-in"],
  ["sign-in-check", "while confirming the sign-in"], ["secret-check", "while checking for secret fields"], ["page-capture", "while capturing the page"]];

export function noScreenshotLine(reason: string, detail?: string): string {
  const text = Object.hasOwn(SCREENSHOT_REASON, reason) ? SCREENSHOT_REASON[reason] : "the browser could not take it";
  const stage = detail === undefined ? undefined : CAPTURE_STAGE.find(([token]) => detail.startsWith(`${token}-`));
  const stopped = detail === undefined ? "" : stage === undefined ? ` (${detail})` : ` ${stage[1]} (${detail.slice(stage[0].length + 1)})`;
  return `No screenshot: ${text}${stopped}.`;
}

export function failureScreenshotReason(failure: Readonly<{ causeChain: readonly Readonly<{ code: string; summary: string }>[] }>): string | undefined {
  const causes = failure.causeChain.filter(cause => cause.code === "BROWSER_SCREENSHOT_CAPTURE_FAILED");
  const refused = causes.find(cause => cause.summary.startsWith(SCREENSHOT_REFUSED));
  const stopped = causes.find(cause => cause.summary.startsWith(SCREENSHOT_STOPPED));
  return refused === undefined ? undefined : noScreenshotLine(refused.summary.slice(SCREENSHOT_REFUSED.length).trim(),
    stopped?.summary.slice(SCREENSHOT_STOPPED.length).trim());
}

export function heldSteps(held: RunDetailWire["heldBeforeStart"]): readonly LogStep[] {
  if (held === undefined) return [];
  return ([["run-queued", "Queued", held.queuedAt], ["run-paused", "Paused", held.pausedAt]] as const).map(([id, title, at]) => {
    const time = formatTimeWithSeconds(at);
    return { id, time, title, entries: [{ kind: "note", id, time, message: title }] };
  });
}

const RUN_CANCELLED_STEP_ID = "run-cancelled";
export function cancelledEnding(cancellation: RunDetailWire["cancellation"]): readonly LogStep[] {
  if (cancellation === undefined) return [];
  const time = formatTimeWithSeconds(cancellation.at);
  return [{ id: RUN_CANCELLED_STEP_ID, time, title: cancellation.title, entries: [{ kind: "note", id: RUN_CANCELLED_STEP_ID, time, message: cancellation.outcome }] }];
}

const RUN_DECISION_STEP_ID = "run-decision";
export function runDecisionStep(decision: RunDetailWire["decision"], lastTime: string | undefined): readonly LogStep[] {
  if (decision === undefined || decision.type === "member-failed") return [];
  const time = lastTime ?? "—";
  const launchEnded = decision.type === "failed-retryable" && decision.options.length === 0;
  const message = launchEnded && decision.context ? `${decision.title}. ${decision.context}` : decision.title;
  const entry: LogEntry = decision.type === "cancelling" || decision.type === "stalled" || launchEnded
    ? { kind: "note", id: RUN_DECISION_STEP_ID, time, message }
    : { kind: "decision", id: RUN_DECISION_STEP_ID, time, decision: { title: decision.title, state: "held", served: decision } };
  return [{ id: RUN_DECISION_STEP_ID, time, title: decision.title, header: false, ...(decision.type === "stalled" ? { interrupted: true } : {}), entries: [entry] }];
}

export function reconcileLaunchRetry(steps: readonly LogStep[], row: QueueSurfaceWire): readonly LogStep[] {
  if (!row.failedLaunch || row.actions.some(action => action.kind === "command" && action.command === "retry"
    && action.key === "retry-launch" && action.expectedVersion === row.rowRevision)) return steps;
  return steps.flatMap(step => {
    const entry = step.entries[0];
    const served = entry?.kind === "decision" ? entry.decision.served : undefined;
    return step.id === RUN_DECISION_STEP_ID && served?.type === "failed-retryable"
      && served.options.some(option => option.send.via === "row-action" && option.send.actionKey === "retry-launch")
      ? runDecisionStep({ ...served, options: [] }, step.time) : [step];
  });
}

export function identityRefusalReason(cause: unknown): string {
  const code = cause instanceof Error ? cause.message : "";
  if (code.endsWith("_MISSING")) return "These logs lack the details that tie them to this run.";
  if (code.endsWith("_DUPLICATE")) return "These logs repeat an entry.";
  return "These logs don't match this run.";
}
