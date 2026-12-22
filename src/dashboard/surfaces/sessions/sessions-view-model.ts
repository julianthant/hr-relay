import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import type { DashboardDayWire } from "../../../models/dashboard/projection.js";
import type { QueueSurfaceWire } from "../shell/shell-model.js";
import type { WorkflowCatalogEntry } from "../workflows/workflow-catalog-model.js";
import { SYSTEM_NAME } from "../../../models/dashboard/status-vocabulary.js";
import { workerBrowserView, workerDirectiveNote, workerElapsedSeconds, type WorkerBrowserSlot } from "./session-panel-model.js";
import { formatDuration } from "../../lib/date-format.js";

type WorkerCardWire = DashboardDayWire["workerCards"][number];
type UnavailableWorkerCard = NonNullable<DashboardDayWire["unavailableWorkerCards"]>[number];

export type SessionWorkerState = "running" | "starting" | "idle" | "waiting" | "paused" | "stopped" | "failed" | "unavailable";
export type SessionBrowserState = "ready" | "active" | "starting" | "unopened" | "closed" | "unavailable" | "failed" | "needs-duo" | "signed-out";
export type SessionControl = "pause" | "resume" | "retry" | "stop" | "remove";
export type SessionNode = Readonly<{ id: string; label: string; state: "completed" | "active" | "pending" | "waiting" | "paused" | "failed" }>;
export type SessionWorker = Readonly<{
  authority?: WorkerCardWire;
  timelineUnavailable?: string;
  id: string;
  label: string;
  workflowId: string;
  workflow: string;
  subject?: string;
  action: string;
  state: SessionWorkerState;
  elapsed?: string;
  timeline?: readonly SessionNode[];
  problem?: string;
  note?: string;
  browsersNote?: string;
  browsers: readonly Readonly<{ id: string; label: string; name?: string; state: SessionBrowserState; reason?: string }>[];
}>;
export type SessionsViewState = Readonly<{ state: "ready"; workers: readonly SessionWorker[]; stale?: true; readOnlyReason?: string }>
  | Readonly<{ state: "loading" }> | Readonly<{ state: "unavailable"; reason: string; diagnostic?: unknown }>;
export function sessionsUnavailable(diagnostic?: unknown): SessionsViewState {
  return { state: "unavailable", reason: formatErrorCatalogFailure(createErrorCatalogFailure("SESSIONS_UNAVAILABLE", {})).text,
    ...(diagnostic === undefined ? {} : { diagnostic }) };
}
export const SESSION_STATE_LABELS: Readonly<Record<SessionWorkerState, string>> = {
  running: "Running", starting: "Starting", idle: "Idle", waiting: "Waiting", paused: "Paused", stopped: "Stopped", failed: "Failed", unavailable: "Unavailable",
};
const SYSTEM_NICKNAME: Readonly<Record<string, string>> = { servicenow: "SNow", sharepoint: "SP" };
const systemLabel = (system: keyof typeof SYSTEM_NAME) => SYSTEM_NICKNAME[system] === undefined ? { label: SYSTEM_NAME[system] } : { label: SYSTEM_NICKNAME[system], name: SYSTEM_NAME[system] };
const UNAVAILABLE_LINE: Readonly<Record<UnavailableWorkerCard["availability"]["reason"], string>> = {
  "worker-member-authority-unavailable": "Relay can't confirm this worker exists.", "worker-current-owner-unavailable": "Relay can't confirm who runs this worker.",
  "worker-browser-closure-or-health-unavailable": "Relay can't confirm this worker's browsers.", "worker-current-run-authority-unavailable": "Relay can't read this worker's run.",
  "worker-lifetime-unavailable": "Relay can't read how long this worker ran.", "worker-current-phase-unavailable": "Relay can't read what this worker is doing.", "worker-card-unavailable": "Relay can't read this worker right now.",
};
const RUNLESS_LINE: Readonly<Record<WorkerCardWire["state"], string>> = {
  idle: "Ready for the next run", starting: "Preparing worker", waiting: "Preparing worker", paused: "Paused between runs", running: "Run in progress", failed: "Last step unknown",
};
const LAST_RUN_LINE: Readonly<Record<NonNullable<Extract<WorkerCardWire["lastRun"], { state: "present" }>["outcome"]>, string>> = {
  done: "Last run finished.", failed: "Last run failed.", cancelled: "Last run was cancelled.", discarded: "Last run was discarded.", interrupted: "Last run was interrupted.", superseded: "Last run was replaced.",
};
const WAITING_LINE: Readonly<Record<NonNullable<WorkerCardWire["waitingActivity"]>, string>> = { acquiring: "Opening browser sessions", authenticating: "Signing in", closing: "Closing browser sessions" };
const TIMELINE_REASON: Readonly<Record<NonNullable<Extract<WorkerCardWire["timeline"], { state: "unavailable" }>["reason"]>, string>> = {
  "run-not-in-day": "Run timeline is not served on this day", "run-unavailable": "Run timeline is not served on this day",
  "no-steps-recorded": "No steps are served for this run", "timeline-incompatible": "The current timeline contains states unavailable in this view",
};
export function sessionStateColor(state: SessionWorkerState): string {
  return state === "failed" ? "text-ui-danger" : state === "waiting" || state === "starting" || state === "unavailable" ? "text-ui-warning"
    : state === "running" ? "text-ui-info" : "text-ui-muted";
}
export function sessionTallies(workers: readonly SessionWorker[]): readonly { state: SessionWorkerState; count: number }[] {
  const order: readonly SessionWorkerState[] = ["running", "starting", "idle", "waiting", "paused", "stopped", "failed", "unavailable"];
  return order.map(state => ({ state, count: workers.filter(worker => worker.state === state).length }))
    .filter(tally => tally.count > 0 || ["running", "starting", "idle"].includes(tally.state));
}
export function sessionWorkerLifetimeKey(card: WorkerCardWire): string {
  return JSON.stringify([card.member, card.controls?.basis.state === "present" ? card.controls.basis.value.lifetimeId : undefined,
    card.browsers.map(browser => [browser.sessionId, browser.observation?.state === "present" ? [browser.observation.instance, browser.observation.configFingerprint, browser.observation.browserMode] : undefined]).sort()]);
}
export function sessionWorkerAuthorityKey(card: WorkerCardWire): string {
  return JSON.stringify([sessionWorkerLifetimeKey(card), card.controls?.basis]);
}

type QueueStep = QueueSurfaceWire["pipeline"][number];
type OpenBrowser = Extract<WorkerBrowserSlot, { state: "open" }>["browser"];

const atStep = (step: QueueStep) => step.state === "active";

function timelineUnavailableReason(card: WorkerCardWire, runId: string | undefined, row: QueueSurfaceWire | undefined): string | undefined {
  if (runId === undefined) return card.currentRun.state === "absent" ? card.currentRun.reason : undefined;
  if (card.timeline?.state === "unavailable") return TIMELINE_REASON[card.timeline.reason];
  if (row === undefined) return TIMELINE_REASON["run-not-in-day"];
  if (row.pipeline.length === 0) return TIMELINE_REASON["no-steps-recorded"];
  return row.pipeline.some(step => step.state === "skipped" || step.state === "cancelled") ? TIMELINE_REASON["timeline-incompatible"] : undefined;
}

function sessionNodeState(step: QueueStep, card: WorkerCardWire): SessionNode["state"] {
  if (step.state === "done") return "completed";
  if (step.state === "blocked") return "waiting";
  if (atStep(step)) return card.state === "paused" ? "paused" : "active";
  return step.state === "failed" ? "failed" : "pending";
}

function openBrowserState(browser: OpenBrowser, card: WorkerCardWire): SessionBrowserState {
  if (browser.signIn === "needs-duo") return "needs-duo";
  if (browser.signIn === "signed-out") return "signed-out";
  if (browser.observation?.state !== "present") return "unavailable";
  const health = browser.observation.health;
  if (health === "starting") return "starting";
  if (health === "authenticated") return "ready";
  if (health === "failed") return "failed";
  return health === "unknown" && card.state === "running" ? "active" : "unavailable";
}

function sessionBrowser(slot: WorkerBrowserSlot, index: number, card: WorkerCardWire): SessionWorker["browsers"][number] {
  if (slot.state !== "open") {
    return { id: `required:${card.workerId}:${index}:${slot.system}`, ...systemLabel(slot.system), state: slot.state === "closed" ? "closed" : "unopened" };
  }
  return { id: slot.browser.sessionId, ...systemLabel(slot.browser.system),
    ...(slot.browser.observation?.state === "unavailable" ? { reason: slot.browser.observation.reason } : {}),
    state: openBrowserState(slot.browser, card) };
}

function workerTimeline(card: WorkerCardWire, runId: string | undefined, row: QueueSurfaceWire | undefined): Pick<SessionWorker, "timeline" | "timelineUnavailable"> {
  const timelineUnavailable = timelineUnavailableReason(card, runId, row);
  const timeline: SessionNode[] | undefined = timelineUnavailable === undefined
    ? row?.pipeline.map(step => ({ id: step.id, label: step.label, state: sessionNodeState(step, card) })) : undefined;
  return timeline === undefined ? { timelineUnavailable } : { timeline };
}

function workerAction(card: WorkerCardWire, row: QueueSurfaceWire | undefined): string {
  if (row?.liveMessage.state === "present") return row.liveMessage.value;
  const stepLabel = row?.pipeline.find(step => atStep(step) || step.state === "blocked" || step.state === "failed")?.label;
  return stepLabel ?? RUNLESS_LINE[card.state];
}

function workerProblemAndNote(card: WorkerCardWire): Pick<SessionWorker, "problem" | "note"> {
  const lastRun = card.lastRun?.state === "present" ? card.lastRun : undefined;
  const problem = card.state === "idle" && lastRun?.outcome !== undefined ? LAST_RUN_LINE[lastRun.outcome] : undefined;
  const note = workerDirectiveNote(card) ?? (card.waitingActivity === undefined ? undefined : WAITING_LINE[card.waitingActivity]);
  return { ...(problem === undefined ? {} : { problem }), ...(note === undefined ? {} : { note }) };
}

function sessionWorkerFromCard(card: WorkerCardWire, workflow: string, day: DashboardDayWire, nowIso: string): SessionWorker {
  const runId = card.currentRun.state === "present" ? card.currentRun.runId : undefined;
  const row = runId === undefined ? undefined : day.queueSurfaces.find(run => run.runId === runId && run.workflowId === card.workflowId);
  return { id: card.workerId, label: `Worker ${card.member.ordinal}`, workflowId: card.workflowId, workflow,
    authority: card, state: card.state,
    ...(row === undefined ? {} : { subject: row.title }),
    action: workerAction(card, row),
    ...(card.state === "idle" ? {} : { elapsed: formatDuration(workerElapsedSeconds(card, nowIso)) }),
    ...workerTimeline(card, runId, row),
    ...workerProblemAndNote(card),
    browsers: workerBrowserView(card).slots.map((slot, index) => sessionBrowser(slot, index, card)),
  };
}

function unavailableSessionWorker(card: UnavailableWorkerCard, workflow: string): SessionWorker {
  return { id: card.workerId, label: `Worker ${card.member.ordinal}`, workflowId: card.member.workflowId, workflow,
    state: "unavailable", subject: `Worker ${card.member.ordinal}`, elapsed: "Time unavailable", action: "Details unavailable", problem: "No actions until it can be read.", browsersNote: UNAVAILABLE_LINE[card.availability.reason], browsers: [] };
}

function sortByWorkflowAndOrdinal(workers: SessionWorker[], cards: readonly (WorkerCardWire | UnavailableWorkerCard)[]): void {
  const ordinals = new Map<string, number>(cards.map(card => [card.workerId, card.member.ordinal]));
  const workflows = [...new Set(workers.map(worker => worker.workflowId))];
  workers.sort((a, b) => workflows.indexOf(a.workflowId) - workflows.indexOf(b.workflowId) || ordinals.get(a.id)! - ordinals.get(b.id)!);
}

export function sessionsFromDay(day: DashboardDayWire, catalog: readonly WorkflowCatalogEntry[], nowIso: string): SessionsViewState {
  if (day.workerAuthority.state !== "present") return sessionsUnavailable(day.workerAuthority);
  const workers: SessionWorker[] = [];
  for (const card of day.workerCards) {
    const registration = catalog.find(entry => entry.id === card.workflowId);
    if (registration === undefined) return sessionsUnavailable({ code: "SESSION_WORKFLOW_UNREGISTERED", workflowId: card.workflowId });
    if (card.browsers.length > 0) workers.push(sessionWorkerFromCard(card, registration.label, day, nowIso));
  }
  for (const card of day.unavailableWorkerCards ?? []) {
    const registration = catalog.find(entry => entry.id === card.member.workflowId);
    if (registration === undefined) return sessionsUnavailable({ code: "SESSION_WORKFLOW_UNREGISTERED", workflowId: card.member.workflowId });
    workers.push(unavailableSessionWorker(card, registration.label));
  }
  if (day.unavailableWorkerCards?.length) sortByWorkflowAndOrdinal(workers, [...day.workerCards, ...day.unavailableWorkerCards]);
  return { state: "ready", workers };
}
