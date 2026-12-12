import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import type { RerunWarningWire } from "../../../models/dashboard/rerun-warning.js";
import type { DetachedRequest, LaunchActivity, LaunchRecovery, LaunchSource, RunDialogEffect, RunDialogState, RunDialogStep } from "./run-dialog-model.js";

export const IDLE: LaunchActivity = { kind: "idle" };
export const NONE: LaunchRecovery = { state: "none" };
export const catalogText = (code: "DASHBOARD_AUTHORITY_REPLACED" | "COMMAND_DISPATCH_FAILED" | "BOUNDARY_VALIDATION_FAILED") =>
  formatErrorCatalogFailure(createErrorCatalogFailure(code, code === "BOUNDARY_VALIDATION_FAILED" ? { source: "http-response" } : {})).text;
export const REFERENCES_UNAVAILABLE = "Reference data is unavailable. Refresh it first.";
export const initialRunDialogState: RunDialogState = { nextRequest: 1, stage: "Input", source: { kind: "start" }, recovery: NONE, detached: [], activity: IDLE };

const requests = (state: RunDialogState): readonly DetachedRequest[] =>
  state.activity.kind === "idle" ? state.detached : [state.activity, ...state.detached];

export const sendingExists = (state: RunDialogState) => requests(state).some(r => r.kind === "submitting" || r.kind === "replanning");

export function heldFingerprint(state: RunDialogState, fingerprint: string): string {
  return requests(state).find(r => r.kind === "submitting" || r.kind === "replanning")?.for ?? fingerprint;
}

export const withoutAnswer = (recovery: LaunchRecovery): LaunchRecovery =>
  recovery.state === "retained" && recovery.answer !== undefined ? { state: "retained", command: recovery.command } : recovery;

export const currentShown = (state: RunDialogState, fingerprint: string) => state.shown?.for === fingerprint ? state.shown : undefined;

export function shownRepeatWarning(state: RunDialogState, fingerprint: string): RerunWarningWire | undefined {
  if (state.source.kind !== "rerun" || state.source.load.state !== "ready") return undefined;
  const { warning, warningFor, acknowledgment } = state.source.load;
  return warning !== undefined && warningFor === fingerprint && warning.rerun.warnings.length > 0 && warning.rerun.warningDigest !== acknowledgment ? warning : undefined;
}

export function step(next: RunDialogState, effects: readonly RunDialogEffect[] = []): RunDialogStep { return { next, effects }; }

export function cleared(state: RunDialogState, keys: readonly ("shown" | "problem" | "prepared" | "unattended")[]): RunDialogState {
  const next: { -readonly [K in keyof RunDialogState]: RunDialogState[K] } = { ...state };
  for (const key of keys) delete next[key];
  return next;
}

export function withWarning(source: LaunchSource, warning: RerunWarningWire, warningFor: string, acknowledgment?: string): LaunchSource {
  if (source.kind !== "rerun" || source.load.state !== "ready") return source;
  return { ...source, load: { ...source.load, warning, warningFor, ...(acknowledgment === undefined ? {} : { acknowledgment }) } };
}

export function closeState(state: RunDialogState): { next: RunDialogState; effects: RunDialogEffect[] } {
  const answered = state.recovery.state === "retained" && state.recovery.answer !== undefined;
  const base = { ...cleared(state, answered ? ["shown", "problem", "prepared", "unattended"] : ["shown", "problem", "unattended"]),
    stage: "Input" as const, activity: IDLE, detached: [] };
  if (answered && state.recovery.state === "retained") return { next: { ...base, recovery: NONE }, effects: [{ kind: "dismiss-recovery", command: state.recovery.command }] };
  return { next: { ...base, recovery: withoutAnswer(state.recovery) }, effects: [] };
}

export function visibleRunDialog(state: RunDialogState, fingerprint: string): RunDialogState {
  const staleShown = state.shown !== undefined && state.shown.for !== fingerprint;
  const staleAnswer = state.recovery.state === "retained" && state.recovery.answer !== undefined && state.recovery.answer.for !== fingerprint;
  if (!staleShown && !staleAnswer) return state;
  return { ...(staleShown ? cleared(state, ["shown"]) : state), recovery: staleAnswer ? withoutAnswer(state.recovery) : state.recovery };
}
