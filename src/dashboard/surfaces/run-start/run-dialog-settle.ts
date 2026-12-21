import type { RerunWarningWire } from "../../../models/dashboard/rerun-warning.js";
import type { StartPlanRequest } from "../../../models/dashboard/start-plan.js";
import type { CommandResult } from "../../../rules/commands/commands.js";
import type { StartPlanResponse } from "../../client/commands/start-commands.js";
import type { DetachedRequest, Planned, RunDialogEffect, RunDialogEvent, RunDialogState, RunDialogStep } from "./run-dialog-model.js";
import { IDLE, NONE, closeState, cleared, retainedRehireOwner, step, withWarning, withoutAnswer } from "./run-dialog-state.js";

type Submitting = Extract<DetachedRequest, { kind: "submitting" }>;
type SubmitSettled = Extract<RunDialogEvent, { type: "submit-settled" }>;

export function findOwner(state: RunDialogState, request: number, kinds: readonly DetachedRequest["kind"][]): DetachedRequest | undefined {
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

function planShown(state: RunDialogState, planned: Planned, effectsWhenClean: readonly RunDialogEffect[]): RunDialogStep {
  const base = { ...state, shown: planned, recovery: withoutAnswer(state.recovery) };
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
  if (event.type === "plan-failed" && findOwner(state, event.request, ["replanning"]) !== undefined) {
    return settle(state, [event.request, fingerprint], ["replanning"], released => {
      const { next, effects } = closeState(released);
      return step(next, [...effects, { kind: "close-dialog" }, { kind: "refusal-toast" }]);
    });
  }
  return settle(state, [event.request, fingerprint], [event.type === "plan-failed" ? "planning" : "checking-warnings"],
    released => step({ ...released, problem: event.message }));
}

function appliedEffect(request: Submitting, reply: CommandResult | undefined): RunDialogEffect {
  const applied = reply !== undefined && (reply.state === "applied" || reply.state === "already-applied") ? reply : undefined;
  const workerStartup = applied?.workerStartup;
  const runId = applied?.affectedTargets.find(target => target.family === "run")?.runId;
  return { kind: "applied", workflowId: request.command.target.workflowId, ...(runId === undefined ? {} : { runId }),
    ...(request.plannedCount === undefined ? {} : { count: request.plannedCount }), ...(workerStartup === undefined ? {} : { workerStartup }) };
}

function settledSubmit(released: RunDialogState, event: SubmitSettled, request: Submitting): RunDialogStep {
  const closed = { ...cleared(released, ["shown", "problem", "prepared", "unattended"]), stage: "Input" as const, activity: IDLE, detached: [], recovery: NONE };
  const { view } = event;
  switch (view.view) {
    case "landed":
      return step(closed, [{ kind: "dismiss-recovery", command: request.command }, { kind: "feedback" }, appliedEffect(request, event.reply), { kind: "close-dialog" }]);
    case "rejected": case "conflict":
      return step(closed, [{ kind: "dismiss-recovery", command: request.command }, { kind: "feedback" }, { kind: "close-dialog" }]);
    case "confirmation-required": {
      const { reply } = event;
      const recovery = released.recovery.state === "retained" && reply !== undefined && reply.state !== "pending"
        ? { ...released.recovery, answer: { reply, for: request.for } } : released.recovery;
      return step({ ...released, problem: view.feedback.text, recovery }, [{ kind: "feedback" }]);
    }
    case "superseded": case "unknown": case "call-refused": case "not-sent":
      return step({ ...released, problem: view.feedback.text }, [{ kind: "feedback" }]);
    case "pending": case "bulk":
      throw new Error(`a start command settled as ${view.view}, which a single start never produces`);
  }
}

function settleClosedSubmit(state: RunDialogState, owner: Submitting, event?: SubmitSettled): RunDialogStep {
  const released = { ...state, detached: state.detached.filter(entry => entry !== owner) };
  const reply = event?.reply;
  if (reply?.commandId !== owner.command.commandId || !retainedRehireOwner(state.recovery, owner)) return step(released);
  const view = event?.view.view;
  if (!(reply.state === "rejected" && view === "rejected" || reply.state === "conflict" && view === "conflict")) return step(released);
  return step({ ...cleared(released, ["prepared"]), recovery: NONE },
    [{ kind: "dismiss-recovery", command: owner.command, beforeTransition: true }]);
}

export function submitSettled(state: RunDialogState, event: SubmitSettled, fingerprint: string): RunDialogStep {
  const owner = findOwner(state, event.request, ["submitting"]);
  if (owner === undefined || owner.kind !== "submitting") return { refused: "superseded" };
  const request = owner;
  if (request.settlementOnly) return settleClosedSubmit(state, request, event);
  const { view } = event;
  const expiryRequest = request.expiryRequest;
  if (request.for === fingerprint && view.view === "rejected" && view.code === "RUN_START_PLAN_EXPIRED" && expiryRequest !== undefined) {
    const replanning: DetachedRequest = { kind: "replanning", request: event.request, for: request.for, planRequest: expiryRequest };
    return step({ ...cleared(replaceOwner(state, owner, replanning), ["shown", "prepared"]), recovery: NONE },
      [{ kind: "dismiss-recovery", command: request.command }, { kind: "request-plan", request: event.request, planRequest: expiryRequest }]);
  }
  return settle(state, [event.request, fingerprint], ["submitting"], released => settledSubmit(released, event, request));
}

export function submitThrew(state: RunDialogState, event: Extract<RunDialogEvent, { type: "submit-threw" }>, fingerprint: string): RunDialogStep {
  return settle(state, [event.request, fingerprint], ["submitting"], (released, owner) => owner.settlementOnly
    ? settleClosedSubmit(state, owner) : step({ ...released, problem: event.message }));
}

export function startChecked(state: RunDialogState, { request, opening }: Extract<RunDialogEvent, { type: "start-checked" }>): RunDialogStep {
  if (state.activity.kind !== "checking-start" || state.activity.request !== request || state.recovery.state !== "retained") return { refused: "superseded" };
  if (opening === undefined) return step({ ...state, activity: IDLE, problem: "The Rehire start could not be confirmed and stays locked." });
  const { command } = state.recovery;
  const closed = closeState({ ...state, recovery: NONE }).next;
  return step(cleared(closed, ["prepared"]), [
    { kind: "recovered", workflowId: command.target.workflowId, opening }, { kind: "close-dialog" },
  ]);
}
