import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import type { RerunWarningWire } from "../../../models/dashboard/rerun-warning.js";
import type { StartPlanRequest } from "../../../models/dashboard/start-plan.js";
import type { CommandResult } from "../../../rules/commands/commands.js";
import type { StartPlanResponse } from "../../client/commands/start-commands.js";
import type { DetachedRequest, Planned, RunDialogEffect, RunDialogEvent, RunDialogState, RunDialogStep } from "./run-dialog-model.js";
import { IDLE, answered, closeState, cleared, step, withWarning } from "./run-dialog-state.js";

type Submitting = Extract<DetachedRequest, { kind: "submitting" }>;
type SubmitSettled = Extract<RunDialogEvent, { type: "submit-settled" }>;

function findOwner(state: RunDialogState, request: number, kinds: readonly DetachedRequest["kind"][]): DetachedRequest | undefined {
  const found = state.activity.kind !== "idle" && state.activity.request === request ? state.activity : state.detached.find(entry => entry.request === request);
  return found !== undefined && kinds.includes(found.kind) ? found : undefined;
}

function release(state: RunDialogState, owner: DetachedRequest): RunDialogState {
  if (state.activity === owner) return { ...state, activity: IDLE };
  const rest = state.detached.filter(entry => entry !== owner);
  return { ...state, activity: IDLE, detached: state.activity.kind === "idle" ? rest : [...rest, state.activity] };
}

function replaceOwner(state: RunDialogState, owner: DetachedRequest, next: DetachedRequest): RunDialogState {
  return state.activity === owner ? { ...state, activity: next } : { ...state, detached: state.detached.map(entry => entry === owner ? next : entry) };
}

function settle<K extends DetachedRequest["kind"]>(state: RunDialogState, at: readonly [request: number, fingerprint: string], kinds: readonly K[],
  payload: (released: RunDialogState, owner: Extract<DetachedRequest, { kind: K }>) => RunDialogStep): RunDialogStep {
  const owner = findOwner(state, at[0], kinds);
  if (owner === undefined) return { refused: "superseded" };
  const released = release(state, owner);
  if (owner.for !== at[1]) return step(released);
  return payload(released, owner as Extract<DetachedRequest, { kind: K }>);
}

function cleanPlan(plan: StartPlanResponse, request: StartPlanRequest): boolean {
  if (plan.refused.length !== 0 || plan.planned.length === 0) return false;
  const left = [...(plan.omittedSteps ?? [])].sort(), right = (request.stepOmissions ?? []).map(({ step: omitted }) => omitted).sort();
  return left.length === right.length && left.every((key, index) => key === right[index]);
}

function checkRefused(state: RunDialogState): RunDialogStep {
  return step({ ...state, checksRevision: state.nextRequest, problem: { checks: true } });
}

function planShown(state: RunDialogState, planned: Planned, effectsWhenClean: readonly RunDialogEffect[]): RunDialogStep {
  const base = { ...state, shown: planned };
  const refused = planned.plan.refused;
  const checks = refused.filter(entry => entry.code === "preflight-failed");
  if (checks.length > 0) return checkRefused(checks.length === refused.length ? state : base);
  const rerun = planned.plan.rerun;
  if (rerun !== undefined && rerun.warnings.length > 0 && rerun.acknowledgment !== rerun.warningDigest && state.source.kind === "rerun" && state.source.load.state === "ready") {
    return step({ ...cleared(base, ["shown"]), source: withWarning(state.source, { workflowId: planned.plan.workflowId, rerun }, planned.for) });
  }
  return step(base, cleanPlan(planned.plan, planned.request) ? effectsWhenClean : []);
}

export function planSettled(state: RunDialogState, event: Extract<RunDialogEvent, { type: "plan-settled" }>, fingerprint: string): RunDialogStep {
  return settle(state, [event.request, fingerprint], ["planning", "replanning"], (released, owner) => owner.kind === "planning"
    ? planShown(released, { for: owner.for, plan: event.plan, request: event.planRequest, expired: false }, [{ kind: "auto-start" }])
    : planShown(released, { for: owner.for, plan: event.plan, request: owner.planRequest, expired: true }, []));
}

export function warningsSettled(state: RunDialogState, warning: RerunWarningWire, request: number, fingerprint: string): RunDialogStep {
  return settle(state, [request, fingerprint], ["checking-warnings"], (released, owner) => {
    const digest = warning.rerun.warningDigest;
    if (warning.rerun.warnings.length > 0 && digest !== owner.acknowledgmentAtDispatch) {
      return step({ ...released, source: withWarning(released.source, warning, fingerprint) });
    }
    return step({ ...released, warningsFor: fingerprint, source: withWarning(released.source, warning, fingerprint, digest) }, [{ kind: "auto-start" }]);
  });
}

export function settledFailure(state: RunDialogState, event: Extract<RunDialogEvent, { type: "warnings-failed" | "plan-failed" }>, fingerprint: string): RunDialogStep {
  return settle(state, [event.request, fingerprint], event.type === "plan-failed" ? ["planning", "replanning"] : ["checking-warnings"],
    (released, owner) => event.type === "plan-failed" && event.code === "PREFLIGHT_BLOCKED" ? checkRefused(released)
      : step({ ...released, problem: owner.kind === "replanning" ? ERROR_CATALOG.RUN_START_READINESS_UNAVAILABLE.text : event.message }));
}

function appliedEffect({ sent }: RunDialogState, request: Submitting, reply: CommandResult | undefined): RunDialogEffect {
  const applied = reply !== undefined && (reply.state === "applied" || reply.state === "already-applied") ? reply : undefined;
  const workerStartup = applied?.workerStartup;
  const runId = applied?.affectedTargets.find(target => target.family === "run")?.runId;
  return { kind: "applied", workflowId: request.command.target.workflowId, count: sent?.find(({ command }) => command.commandId === applied?.commandId)?.items.length ?? request.plannedCount,
    ...(runId === undefined ? {} : { runId }), ...(workerStartup === undefined ? {} : { workerStartup }) };
}

function settledSubmit(released: RunDialogState, event: SubmitSettled, request: Submitting): RunDialogStep {
  const { view } = event;
  switch (view.view) {
    case "landed":
      return step(closeState(released), [{ kind: "feedback" }, appliedEffect(released, request, event.reply), { kind: "close-dialog" }]);
    case "rejected": case "conflict": case "confirmation-required": {
      const next = answered(released, request.command.commandId);
      if (event.reply?.state === "rejected" && event.reply.activeEntry !== undefined) {
        return step({ ...next, problem: { activeEntry: event.reply.activeEntry } }, [{ kind: "feedback" }]);
      }
      return step({ ...next, problem: view.feedback.code === "COMMAND_CONFLICT"
        ? "Refresh and review the newer change" : view.feedback.text }, [{ kind: "feedback" }]);
    }
    case "unknown":
      return step(released);
    case "superseded": case "call-refused": case "not-sent":
      return step({ ...released, problem: view.feedback.text }, [{ kind: "feedback" }]);
    case "pending": case "bulk":
      throw new Error(`a start command settled as ${view.view}, which a single start never produces`);
  }
}

export function submitSettled(state: RunDialogState, event: SubmitSettled, fingerprint: string): RunDialogStep {
  const owner = findOwner(state, event.request, ["submitting"]);
  if (owner === undefined || owner.kind !== "submitting") return { refused: "superseded" };
  const { view } = event;
  const rejection = owner.for === fingerprint && view.view === "rejected" ? view.code : undefined;
  if (rejection === "RUN_START_READINESS_BLOCKED") {
    return checkRefused(answered(release(state, owner), owner.command.commandId));
  }
  if (rejection === "RUN_START_PLAN_EXPIRED") {
    const planRequest = owner.expiryRequest;
    const replanning: DetachedRequest = { kind: "replanning", request: event.request, for: owner.for, planRequest };
    return step(answered(replaceOwner(state, owner, replanning), owner.command.commandId), [{ kind: "request-plan", request: event.request, planRequest }]);
  }
  return settle(state, [event.request, fingerprint], ["submitting"], released => settledSubmit(released, event, owner));
}

export function submitUnanswered(state: RunDialogState, { request, waiting }: Extract<RunDialogEvent, { type: "submit-unanswered" }>): RunDialogStep {
  const owner = findOwner(state, request, ["submitting"]);
  if (owner?.kind !== "submitting" || (owner.unanswered ?? false) === waiting) return { refused: "superseded" };
  const next = replaceOwner(state, owner, { ...owner, unanswered: waiting });
  return step(waiting ? cleared(next, ["unattended"]) : next);
}

export function submitThrew(state: RunDialogState, event: Extract<RunDialogEvent, { type: "submit-threw" }>, fingerprint: string): RunDialogStep {
  return settle(state, [event.request, fingerprint], ["submitting"], released => step({ ...released, problem: event.message }));
}
