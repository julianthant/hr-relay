import type { RerunWarningWire } from "../../../models/dashboard/rerun-warning.js";
import type { StartPlanRequest } from "../../../models/dashboard/start-plan.js";
import type { CommandResult } from "../../../rules/commands/commands.js";
import type { StartPlanResponse } from "../../client/commands/start-commands.js";
import type { DetachedRequest, Planned, RunDialogEffect, RunDialogEvent, RunDialogState, RunDialogStep } from "./run-dialog-model.js";
import { IDLE, NONE, closeState, cleared, step, withWarning, withoutAnswer } from "./run-dialog-state.js";

type Owner = { readonly request: DetachedRequest; readonly detached: boolean };
type Submitting = Extract<DetachedRequest, { kind: "submitting" }>;
type SubmitSettled = Extract<RunDialogEvent, { type: "submit-settled" }>;

export function findOwner(state: RunDialogState, request: number, kinds: readonly DetachedRequest["kind"][]): Owner | undefined {
  if (state.activity.kind !== "idle" && state.activity.request === request) return kinds.includes(state.activity.kind) ? { request: state.activity, detached: false } : undefined;
  const found = state.detached.find(entry => entry.request === request);
  return found !== undefined && kinds.includes(found.kind) ? { request: found, detached: true } : undefined;
}

function release(state: RunDialogState, owner: Owner): RunDialogState {
  if (!owner.detached) return { ...state, activity: IDLE };
  const rest = state.detached.filter(entry => entry !== owner.request);
  return { ...state, activity: IDLE, detached: state.activity.kind === "idle" ? rest : [...rest, state.activity] };
}

function replaceOwner(state: RunDialogState, owner: Owner, next: DetachedRequest): RunDialogState {
  return owner.detached ? { ...state, detached: state.detached.map(entry => entry === owner.request ? next : entry) } : { ...state, activity: next };
}

function settle<K extends DetachedRequest["kind"]>(state: RunDialogState, target: { readonly request: number; readonly kinds: readonly K[]; readonly fingerprint: string },
  payload: (released: RunDialogState, owner: Extract<DetachedRequest, { kind: K }>) => RunDialogStep): RunDialogStep {
  const owner = findOwner(state, target.request, target.kinds);
  if (owner === undefined) return { refused: "superseded" };
  const released = release(state, owner);
  if (owner.request.for !== target.fingerprint) return step(released);
  return payload(released, owner.request as Extract<DetachedRequest, { kind: K }>);
}

function sameStepKeys(left: readonly string[], right: readonly string[]): boolean {
  const a = [...left].sort(); const b = [...right].sort();
  return a.length === b.length && a.every((key, index) => key === b[index]);
}

function cleanPlan(plan: StartPlanResponse, request: StartPlanRequest): boolean {
  return plan.refused.length === 0 && plan.planned.length > 0
    && sameStepKeys(plan.omittedSteps ?? [], (request.stepOmissions ?? []).map(({ step: omitted }) => omitted));
}

const warningNeedsAcknowledgment = (plan: StartPlanResponse) =>
  plan.rerun !== undefined && plan.rerun.warnings.length > 0 && plan.rerun.acknowledgment !== plan.rerun.warningDigest;

function planShown(state: RunDialogState, planned: Planned, effectsWhenClean: readonly RunDialogEffect[]): RunDialogStep {
  const base = { ...state, shown: planned, recovery: withoutAnswer(state.recovery) };
  const rerun = planned.plan.rerun;
  if (rerun !== undefined && warningNeedsAcknowledgment(planned.plan) && state.source.kind === "rerun" && state.source.load.state === "ready") {
    return step({ ...cleared(base, ["shown"]), source: withWarning(state.source, { workflowId: planned.plan.workflowId, rerun }, planned.for) });
  }
  return step(base, cleanPlan(planned.plan, planned.request) ? effectsWhenClean : []);
}

export function planSettled(state: RunDialogState, event: Extract<RunDialogEvent, { type: "plan-settled" }>, fingerprint: string): RunDialogStep {
  return settle(state, { request: event.request, kinds: ["planning", "replanning"], fingerprint }, (released, owner) => owner.kind === "planning"
    ? planShown(released, { for: owner.for, plan: event.plan, request: event.planRequest, expired: false }, [{ kind: "auto-start" }])
    : planShown(released, { for: owner.for, plan: event.plan, request: owner.planRequest, expired: true }, []));
}

export function warningsSettled(state: RunDialogState, warning: RerunWarningWire, target: { readonly request: number; readonly fingerprint: string }): RunDialogStep {
  return settle(state, { request: target.request, kinds: ["checking-warnings"], fingerprint: target.fingerprint }, (released, owner) => {
    const digest = warning.rerun.warningDigest;
    if (warning.rerun.warnings.length > 0 && digest !== owner.acknowledgmentAtDispatch) {
      return step({ ...released, source: withWarning(released.source, warning, target.fingerprint) });
    }
    return step({ ...released, warningsFor: target.fingerprint, source: withWarning(released.source, warning, target.fingerprint, digest) }, [{ kind: "auto-start" }]);
  });
}

export function settledFailure(state: RunDialogState, event: Extract<RunDialogEvent, { type: "warnings-failed" | "plan-failed" }>, fingerprint: string): RunDialogStep {
  if (event.type === "plan-failed" && findOwner(state, event.request, ["replanning"]) !== undefined) {
    return settle(state, { request: event.request, kinds: ["replanning"], fingerprint }, released => {
      const { next, effects } = closeState(released);
      return step(next, [...effects, { kind: "close-dialog" }, { kind: "refusal-toast" }]);
    });
  }
  return settle(state, { request: event.request, kinds: [event.type === "plan-failed" ? "planning" : "checking-warnings"], fingerprint },
    released => step({ ...released, problem: event.message }));
}

function replanAfterExpiry(state: RunDialogState, owner: Owner, request: Submitting, expiryRequest: StartPlanRequest): RunDialogStep {
  const replanning: DetachedRequest = { kind: "replanning", request: request.request, for: request.for, planRequest: expiryRequest };
  return step({ ...cleared(replaceOwner(state, owner, replanning), ["shown", "prepared"]), recovery: NONE },
    [{ kind: "dismiss-recovery", command: request.command }, { kind: "request-plan", request: request.request, planRequest: expiryRequest }]);
}

function appliedEffect(request: Submitting, reply: CommandResult | undefined): RunDialogEffect {
  const applied = reply !== undefined && (reply.state === "applied" || reply.state === "already-applied") ? reply : undefined;
  const workerStartup = applied?.workerStartup;
  const runId = applied?.affectedTargets.find(target => target.family === "run")?.runId;
  return { kind: "applied", workflowId: request.command.target.workflowId, ...(runId === undefined ? {} : { runId }),
    ...(request.plannedCount === undefined ? {} : { count: request.plannedCount }), ...(workerStartup === undefined ? {} : { workerStartup }) };
}

function confirmationRequired(released: RunDialogState, event: SubmitSettled, request: Submitting, problem: string): RunDialogStep {
  const reply = event.reply;
  const recovery = released.recovery.state === "retained" && reply !== undefined && reply.state !== "pending"
    ? { ...released.recovery, answer: { reply, for: request.for } } : released.recovery;
  return step({ ...released, problem, recovery }, [{ kind: "feedback" }]);
}

function settledSubmit(released: RunDialogState, event: SubmitSettled, request: Submitting): RunDialogStep {
  const closed = { ...cleared(released, ["shown", "problem", "prepared", "unattended"]), stage: "Input" as const, activity: IDLE, detached: [], recovery: NONE };
  const { view } = event;
  switch (view.view) {
    case "landed":
      return step(closed, [{ kind: "dismiss-recovery", command: request.command }, { kind: "feedback" }, appliedEffect(request, event.reply), { kind: "close-dialog" }]);
    case "rejected": case "conflict":
      return step(closed, [{ kind: "dismiss-recovery", command: request.command }, { kind: "feedback" }, { kind: "close-dialog" }]);
    case "confirmation-required":
      return confirmationRequired(released, event, request, view.feedback.text);
    case "superseded": case "unknown": case "call-refused": case "not-sent":
      return step({ ...released, problem: view.feedback.text }, [{ kind: "feedback" }]);
    case "pending": case "bulk":
      throw new Error(`a start command settled as ${view.view}, which a single start never produces`);
  }
}

export function submitSettled(state: RunDialogState, event: SubmitSettled, fingerprint: string): RunDialogStep {
  const owner = findOwner(state, event.request, ["submitting"]);
  if (owner === undefined || owner.request.kind !== "submitting") return { refused: "superseded" };
  const request = owner.request;
  const { view } = event;
  const expiryRequest = request.expiryRequest;
  if (request.for === fingerprint && view.view === "rejected" && view.code === "RUN_START_PLAN_EXPIRED" && expiryRequest !== undefined) {
    return replanAfterExpiry(state, owner, request, expiryRequest);
  }
  return settle(state, { request: event.request, kinds: ["submitting"], fingerprint }, released => settledSubmit(released, event, request));
}

export function submitThrew(state: RunDialogState, event: Extract<RunDialogEvent, { type: "submit-threw" }>, fingerprint: string): RunDialogStep {
  return settle(state, { request: event.request, kinds: ["submitting"], fingerprint }, released => step({ ...released, problem: event.message }));
}
