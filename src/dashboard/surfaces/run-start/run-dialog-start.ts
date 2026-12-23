import type { DetachedRequest, Planned, RunDialogEvent, RunDialogState, RunDialogStep, SentStart } from "./run-dialog-model.js";
import { startRefusal } from "./run-dialog-refusals.js";
import { IDLE, REFERENCES_UNAVAILABLE, catalogText, cleared, shownRepeatWarning, step, withWarning } from "./run-dialog-state.js";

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

function sharesItem({ command, items }: SentStart, next: SentStart): boolean {
  return command.target.workflowId === next.command.target.workflowId && items.some(item => next.items.includes(item));
}

function submitShown(state: RunDialogState, event: StartEvent, current: Planned, fingerprint: string): RunDialogStep {
  if (event.authority.state === "replaced") return step({ ...state, problem: catalogText("DASHBOARD_AUTHORITY_REPLACED") });
  const command = state.prepared?.target.startPlanId === current.plan.startPlanId ? state.prepared : event.prepare(current.plan);
  const start: SentStart = { command, items: current.plan.planned.map(({ matchKey }) => matchKey) };
  const others = (state.sent ?? []).filter(entry => entry.command.commandId !== command.commandId);
  const earlier = others.filter(entry => sharesItem(entry, start)).map(entry => entry.command);
  const request = state.nextRequest;
  return step({ ...cleared(state, ["problem"]), nextRequest: request + 1, prepared: command, sent: [...others, start],
    activity: { kind: "submitting", request, for: fingerprint, command, plannedCount: current.plan.planned.length, expiryRequest: current.request } },
  [{ kind: "submit", request, command, plan: current.plan, ...(earlier.length === 0 ? {} : { earlier }) }]);
}

export function startTransition(state: RunDialogState, event: StartEvent, fingerprint: string): RunDialogStep {
  const current = state.shown?.for === fingerprint ? state.shown : undefined;
  const refusal = startRefusal(state, event.gates, current);
  if (refusal !== undefined) return { refused: refusal };
  return current === undefined ? planFresh(state, event, fingerprint) : submitShown(state, event, current, fingerprint);
}

export function bindingChanged(state: RunDialogState, sameOperator: boolean): RunDialogStep {
  const goesOn = (entry: DetachedRequest) => entry.kind === "planning" || entry.kind === "checking-warnings" || sameOperator && entry.kind === "submitting";
  const { activity } = state;
  const detached = state.detached.filter(goesOn);
  if (activity.kind === "idle" || !goesOn(activity)) return step({ ...state, activity: IDLE, detached });
  return activity.kind === "submitting" ? step({ ...state, detached }) : step({ ...state, activity: IDLE, detached: [...detached, activity] });
}
