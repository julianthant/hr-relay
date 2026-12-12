import type { LaunchGates, Planned, RunDialogRefusal, RunDialogState } from "./run-dialog-model.js";
import { sendingExists } from "./run-dialog-state.js";

const sourceNotReady = (state: RunDialogState): boolean => state.source.kind === "rerun" && state.source.load.state !== "ready";

function recoveryBlocksStart(state: RunDialogState, current: Planned | undefined): boolean {
  if (state.recovery.state === "unreadable") return true;
  return state.recovery.state === "retained" && current?.plan.startPlanId !== state.recovery.command.target.startPlanId;
}

const planBlocksStart = (gates: LaunchGates, current: Planned | undefined): boolean =>
  current !== undefined && (current.plan.refused.length > 0 || gates.omissionMismatch || gates.plannedCount === 0);

function startBlocked(state: RunDialogState, gates: LaunchGates, current: Planned | undefined): boolean {
  if (gates.checksBlocked || recoveryBlocksStart(state, current) || sourceNotReady(state)) return true;
  if (gates.stepsBlocked || gates.optionsBlocked) return true;
  return (state.source.kind === "start" ? gates.inputBlocked : gates.rerunInputBlocked) || planBlocksStart(gates, current);
}

export function startRefusal(state: RunDialogState, gates: LaunchGates, current: Planned | undefined): RunDialogRefusal | undefined {
  if (gates.next !== null) return "not-here";
  if (state.activity.kind !== "idle" || sendingExists(state)) return "busy";
  return startBlocked(state, gates, current) ? "blocked" : undefined;
}

export function continueRefusal(state: RunDialogState, gates: LaunchGates): RunDialogRefusal | undefined {
  if (state.activity.kind !== "idle") return "busy";
  if (gates.next === null) return "not-here";
  if (state.recovery.state !== "none" || sourceNotReady(state)) return "blocked";
  if (state.stage === "Input" && gates.inputBlocked) return "blocked";
  if (state.stage === "Steps" && (gates.rerunInputBlocked || gates.stepsBlocked)) return "blocked";
  if (state.stage === "Start" && (gates.optionsBlocked || gates.checksBlocked)) return "blocked";
  return undefined;
}

export function replayRefusal(state: RunDialogState): RunDialogRefusal | undefined {
  if (state.recovery.state !== "retained" || state.recovery.answer !== undefined) return "not-here";
  return state.activity.kind !== "idle" || sendingExists(state) ? "busy" : undefined;
}
