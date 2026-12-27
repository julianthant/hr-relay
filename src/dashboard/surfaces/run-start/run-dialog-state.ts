import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import type { RerunWarningWire } from "../../../models/dashboard/rerun-warning.js";
import type { DetachedRequest, LaunchActivity, LaunchSource, RunDialogEffect, RunDialogState, RunDialogStep } from "./run-dialog-model.js";

export const IDLE: LaunchActivity = { kind: "idle" };
export const catalogText = (code: "DASHBOARD_AUTHORITY_REPLACED" | "COMMAND_DISPATCH_FAILED" | "BOUNDARY_VALIDATION_FAILED") =>
  formatErrorCatalogFailure(createErrorCatalogFailure(code, code === "BOUNDARY_VALIDATION_FAILED" ? { source: "http-response" } : {})).text;
export const REFERENCES_UNAVAILABLE = "Reference data is unavailable. Refresh it first.";
export const initialRunDialogState: RunDialogState = { nextRequest: 1, stage: "Input", source: { kind: "start" }, detached: [], activity: IDLE };

const requests = (state: RunDialogState): readonly DetachedRequest[] =>
  state.activity.kind === "idle" ? state.detached : [state.activity, ...state.detached];

const sending = (request: DetachedRequest) => request.kind === "submitting" || request.kind === "replanning";

export const sendingExists = (state: RunDialogState) => requests(state).some(sending);

export const stillSubmitting = (state: RunDialogState, request: number) =>
  requests(state).some(entry => entry.kind === "submitting" && entry.request === request);

export const startUnanswered = (state: RunDialogState) =>
  requests(state).some(entry => entry.kind === "submitting" && entry.unanswered === true);

export function heldFingerprint(state: RunDialogState, fingerprint: string): string {
  return requests(state).find(sending)?.for ?? fingerprint;
}

export function shownRepeatWarning(state: RunDialogState, fingerprint: string): RerunWarningWire | undefined {
  if (state.source.kind !== "rerun" || state.source.load.state !== "ready") return undefined;
  const { warning, warningFor, acknowledgment } = state.source.load;
  return warning !== undefined && warningFor === fingerprint && warning.rerun.warnings.length > 0 && warning.rerun.warningDigest !== acknowledgment ? warning : undefined;
}

export function step(next: RunDialogState, effects: readonly RunDialogEffect[] = []): RunDialogStep { return { next, effects }; }

export function cleared(state: RunDialogState, keys: readonly ("shown" | "problem" | "prepared" | "sent" | "unattended" | "warningsFor")[]): RunDialogState {
  const next: { -readonly [K in keyof RunDialogState]: RunDialogState[K] } = { ...state };
  for (const key of keys) delete next[key];
  return next;
}

export function answered(state: RunDialogState, commandId: string): RunDialogState {
  const next = cleared(state, ["shown", "prepared"]);
  return next.sent === undefined ? next : { ...next, sent: next.sent.filter(({ command }) => command.commandId !== commandId) };
}

export function withWarning(source: LaunchSource, warning: RerunWarningWire, warningFor: string, acknowledgment?: string): LaunchSource {
  if (source.kind !== "rerun" || source.load.state !== "ready") return source;
  return { ...source, load: { ...source.load, warning, warningFor, ...(acknowledgment === undefined ? {} : { acknowledgment }) } };
}

export function closeState(state: RunDialogState): RunDialogState {
  return { ...cleared(state, ["shown", "problem", "prepared", "sent", "unattended"]), stage: "Input", source: { kind: "start" }, activity: IDLE, detached: [] };
}

export function visibleRunDialog(state: RunDialogState, fingerprint: string): RunDialogState {
  return state.shown !== undefined && state.shown.for !== fingerprint ? cleared(state, ["shown"]) : state;
}
