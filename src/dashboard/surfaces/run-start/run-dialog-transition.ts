import type { RerunLoad, RunDialogEvent, RunDialogState, RunDialogStep, RunStartStage, LaunchSource } from "./run-dialog-model.js";
import { continueRefusal } from "./run-dialog-refusals.js";
import { planSettled, settledFailure, submitSettled, submitThrew, warningsSettled } from "./run-dialog-settle.js";
import { bindingChanged, replayTransition, retainedTransition, startTransition } from "./run-dialog-start.js";
import { IDLE, catalogText, cleared, closeState, sendingExists, step, withoutAnswer } from "./run-dialog-state.js";
import { rerunsInOneClick } from "./run-start-rerun-model.js";

type NavigationEvent = Extract<RunDialogEvent, { type: "open" | "source-loaded" | "source-failed" | "retry-source" | "attend" | "pick-workflow" | "draft-changed" | "close" | "go-to" | "continue" }>;
type RequestEvent = Exclude<RunDialogEvent, NavigationEvent>;

function stageOrder(source: LaunchSource): readonly RunStartStage[] {
  return source.kind === "start" ? ["Input", "Start"] : ["Steps", "Start"];
}

function openDialog(state: RunDialogState, event: Extract<RunDialogEvent, { type: "open" }>): RunDialogStep {
  const base = { ...cleared(state, ["shown", "problem", "unattended"]), activity: IDLE, detached: [], recovery: event.recovery };
  if (event.rerun === undefined) return step({ ...base, stage: "Input", source: { kind: "start" } });
  const request = state.nextRequest;
  return step({ ...base, nextRequest: request + 1, ...(event.unattended === true ? { stage: "Start", unattended: "waiting" } : { stage: "Steps" }),
    source: { kind: "rerun", request: event.rerun, load: { state: "loading", request } } }, [{ kind: "load-source", request }]);
}

function sourceSettled(state: RunDialogState, event: Extract<RunDialogEvent, { type: "source-loaded" | "source-failed" }>): RunDialogStep {
  const source = state.source;
  if (source.kind !== "rerun" || source.load.state !== "loading" || source.load.request !== event.request) return { refused: "superseded" };
  if (event.type === "source-failed") return step({ ...cleared(state, ["unattended"]), stage: state.unattended === undefined ? state.stage : "Steps", source: { ...source, load: { state: "failed", message: event.message, retryable: event.retryable } } });
  const identity = event.snapshot.source;
  const load: RerunLoad = identity.runId === source.request.runId && identity.version === source.request.expectedVersion
    ? { state: "ready", snapshot: event.snapshot } : { state: "failed", message: catalogText("BOUNDARY_VALIDATION_FAILED"), retryable: false };
  const next = { ...state, source: { ...source, load } };
  if (state.unattended === undefined || load.state === "ready" && rerunsInOneClick(load.snapshot)) return step(next);
  return step({ ...cleared(next, ["unattended"]), stage: "Steps" });
}

function retrySource(state: RunDialogState): RunDialogStep {
  const source = state.source;
  if (source.kind !== "rerun" || source.load.state !== "failed" || !source.load.retryable) return { refused: "superseded" };
  const request = state.nextRequest;
  return step({ ...state, nextRequest: request + 1, source: { ...source, load: { state: "loading", request } } }, [{ kind: "load-source", request }]);
}

function attend(state: RunDialogState): RunDialogStep {
  if (state.unattended === undefined) return { refused: "not-here" };
  return state.activity.kind === "idle" ? step(cleared(state, ["unattended"])) : { refused: "busy" };
}

function pickWorkflow(state: RunDialogState): RunDialogStep {
  if (sendingExists(state)) return { refused: "busy" };
  return step({ ...cleared(state, ["shown", "problem"]), stage: "Input", activity: IDLE, detached: [], recovery: withoutAnswer(state.recovery) });
}

function goTo(state: RunDialogState, event: Extract<RunDialogEvent, { type: "go-to" }>): RunDialogStep {
  if (sendingExists(state)) return { refused: "busy" };
  const order = event.path ?? stageOrder(state.source);
  if (!order.includes(event.stage) || order.indexOf(event.stage) >= order.indexOf(state.stage)) return { refused: "not-here" };
  return step({ ...state, stage: event.stage });
}

function continueStage(state: RunDialogState, event: Extract<RunDialogEvent, { type: "continue" }>): RunDialogStep {
  const refusal = continueRefusal(state, event.gates);
  if (refusal !== undefined) return { refused: refusal };
  return step({ ...state, stage: event.gates.next ?? state.stage });
}

function navigate(state: RunDialogState, event: NavigationEvent): RunDialogStep {
  switch (event.type) {
    case "open": return openDialog(state, event);
    case "source-loaded": case "source-failed": return sourceSettled(state, event);
    case "retry-source": return retrySource(state);
    case "attend": return attend(state);
    case "pick-workflow": return pickWorkflow(state);
    case "draft-changed": return step({ ...cleared(state, ["shown", "problem"]), recovery: withoutAnswer(state.recovery) });
    case "close": { const { next, effects } = closeState(state); return step(next, effects); }
    case "go-to": return goTo(state, event);
    case "continue": return continueStage(state, event);
  }
}

function settleRequest(state: RunDialogState, event: RequestEvent, fingerprint: string): RunDialogStep {
  switch (event.type) {
    case "warnings-settled": return warningsSettled(state, event.warning, { request: event.request, fingerprint });
    case "warnings-failed": case "plan-failed": return settledFailure(state, event, fingerprint);
    case "plan-settled": return planSettled(state, event, fingerprint);
    case "start": return startTransition(state, event, fingerprint);
    case "replay": return replayTransition(state, event, fingerprint);
    case "retained": return retainedTransition(state, event);
    case "submit-threw": return submitThrew(state, event, fingerprint);
    case "submit-settled": return submitSettled(state, event, fingerprint);
    case "binding-changed": return bindingChanged(state);
  }
}

function dialogTransition(state: RunDialogState, event: RunDialogEvent, fingerprint: string): RunDialogStep {
  switch (event.type) {
    case "open": case "source-loaded": case "source-failed": case "retry-source": case "attend":
    case "pick-workflow": case "draft-changed": case "close": case "go-to": case "continue":
      return navigate(state, event);
    default:
      return settleRequest(state, event, fingerprint);
  }
}

export function runDialogTransition(state: RunDialogState, event: RunDialogEvent, fingerprint: string): RunDialogStep {
  const result = dialogTransition(state, event, fingerprint);
  if ("refused" in result || result.next.unattended !== "started") return result;
  const goesOn = result.next.activity.kind !== "idle" || result.effects.some(effect => effect.kind === "auto-start");
  return goesOn ? result : step(cleared(result.next, ["unattended"]), result.effects);
}
