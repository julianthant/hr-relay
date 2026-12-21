import type { DetachedRequest, Planned, RunDialogEvent, RunDialogState, RunDialogStep } from "./run-dialog-model.js";
import { replayRefusal, startRefusal } from "./run-dialog-refusals.js";
import { findOwner } from "./run-dialog-settle.js";
import { IDLE, REFERENCES_UNAVAILABLE, catalogText, cleared, sendingExists, shownRepeatWarning, step, withWarning } from "./run-dialog-state.js";

type StartEvent = Extract<RunDialogEvent, { type: "start" }>;

function planFresh(state: RunDialogState, event: StartEvent, fingerprint: string): RunDialogStep {
  if (event.gates.referencesUnavailable) return step({ ...state, problem: REFERENCES_UNAVAILABLE });
  const request = state.nextRequest;
  const next = { ...cleared(state, ["problem"]), nextRequest: request + 1, ...(state.unattended === undefined ? {} : { unattended: "started" as const }) };
  const consented = shownRepeatWarning(state, fingerprint);
  if (consented !== undefined) {
    const warningAcknowledgment = consented.rerun.warningDigest;
    return step({ ...next, warningsFor: fingerprint, source: withWarning(state.source, consented, fingerprint, warningAcknowledgment),
      activity: { kind: "planning", request, for: fingerprint } },
    [{ kind: "request-plan", request, planRequest: { ...event.planRequest(), warningAcknowledgment } }]);
  }
  if (state.source.kind === "rerun" && state.source.load.state === "ready" && state.warningsFor !== fingerprint) {
    const acknowledgment = state.source.load.acknowledgment;
    return step({ ...next,
      activity: { kind: "checking-warnings", request, for: fingerprint, ...(acknowledgment === undefined ? {} : { acknowledgmentAtDispatch: acknowledgment }) } },
    [{ kind: "check-warnings", request }]);
  }
  return step({ ...next, activity: { kind: "planning", request, for: fingerprint } },
    [{ kind: "request-plan", request, planRequest: event.planRequest() }]);
}

function submitShown(state: RunDialogState, event: StartEvent, current: Planned, fingerprint: string): RunDialogStep {
  if (event.authority.state === "replaced") return step({ ...state, problem: catalogText("DASHBOARD_AUTHORITY_REPLACED") });
  const command = state.prepared?.target.startPlanId === current.plan.startPlanId ? state.prepared : event.prepare(current.plan);
  const expiryRequest = state.prepared === undefined && state.recovery.state === "none" ? current.request : undefined;
  const request = state.nextRequest;
  return step({ ...cleared(state, ["problem"]), nextRequest: request + 1, prepared: command,
    activity: { kind: "submitting", request, for: fingerprint, command, plannedCount: current.plan.planned.length, ...(expiryRequest === undefined ? {} : { expiryRequest }) } },
  [{ kind: "retain-and-submit", request, command, plan: current.plan }]);
}

export function startTransition(state: RunDialogState, event: StartEvent, fingerprint: string): RunDialogStep {
  const current = state.shown?.for === fingerprint ? state.shown : undefined;
  const refusal = startRefusal(state, event.gates, current);
  if (refusal !== undefined) return { refused: refusal };
  return current === undefined ? planFresh(state, event, fingerprint) : submitShown(state, event, current, fingerprint);
}

export function replayTransition(state: RunDialogState, event: Extract<RunDialogEvent, { type: "replay" }>, fingerprint: string): RunDialogStep {
  const refusal = replayRefusal(state);
  if (refusal !== undefined || state.recovery.state !== "retained") return { refused: refusal ?? "not-here" };
  if (event.authority.state === "replaced") return step({ ...state, problem: catalogText("DASHBOARD_AUTHORITY_REPLACED") });
  const command = state.recovery.command;
  const request = state.nextRequest;
  const plannedCount = state.shown?.plan.planned.length;
  const plan = state.shown?.plan.startPlanId === command.target.startPlanId ? state.shown.plan : undefined;
  return step({ ...cleared(state, ["problem"]), nextRequest: request + 1,
    activity: { kind: "submitting", request, for: fingerprint, command, ...(plannedCount === undefined ? {} : { plannedCount }) } },
  [{ kind: "retain-and-submit", request, command, ...(plan === undefined ? {} : { plan }) }]);
}

export function checkStartTransition(state: RunDialogState, event: Extract<RunDialogEvent, { type: "check-start" }>, fingerprint: string): RunDialogStep {
  if (state.recovery.state !== "retained" || !state.recovery.checkOnly || state.recovery.answer !== undefined) return { refused: "not-here" };
  if (state.activity.kind !== "idle" || sendingExists(state)) return { refused: "busy" };
  if (event.authority.state !== "ok") return { refused: "blocked" };
  const request = state.nextRequest;
  return step({ ...cleared(state, ["problem"]), nextRequest: request + 1, activity: { kind: "checking-start", request, for: fingerprint } },
    [{ kind: "check-start", request, command: state.recovery.command }]);
}

export function retainedTransition(state: RunDialogState, event: Extract<RunDialogEvent, { type: "retained" }>): RunDialogStep {
  const owner = findOwner(state, event.request, ["submitting"]);
  if (owner === undefined || owner.kind !== "submitting") return { refused: "superseded" };
  const command = owner.command;
  const answer = state.recovery.state === "retained" && state.recovery.command.commandId === command.commandId ? state.recovery.answer : undefined;
  return step({ ...state, prepared: command, recovery: { state: "retained", command,
    ...(event.checkOnly ? { checkOnly: true } : {}), ...(answer === undefined ? {} : { answer }) } });
}

export function bindingChanged(state: RunDialogState): RunDialogStep {
  const reads = (entry: DetachedRequest) => entry.kind === "planning" || entry.kind === "checking-warnings";
  const moved = state.activity.kind !== "idle" && reads(state.activity) ? [state.activity] : [];
  return step({ ...state, activity: IDLE, detached: [...state.detached.filter(reads), ...moved] });
}
