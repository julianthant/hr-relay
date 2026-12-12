import { useCallback, useEffect, useRef, useState } from "react";
import type { RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import type { CommandOutcome } from "../../app/commands/command-executor.js";
import { commandAttemptView } from "../../app/commands/command-outcome.js";
import type { RunDialogEffect, RunDialogEffects, RunDialogEvent, RunDialogState, RunDialogStep, RunStartStage } from "./run-dialog-model.js";
import { runDialogTransition } from "./run-dialog-transition.js";
import { catalogText, heldFingerprint, initialRunDialogState } from "./run-dialog-state.js";
import type { LaunchVerificationPlan } from "./run-launch-recovery.js";
import { sourceFailure } from "./run-source-failure.js";

type MachineInput = Readonly<{ stage: RunStartStage; setStage: (stage: RunStartStage) => void; fingerprint: string; effects: RunDialogEffects }>;

type Machine = {
  live: RunDialogState;
  latest: MachineInput;
  outcome: CommandOutcome | undefined;
  autoStart: boolean;
  readonly setState: (state: RunDialogState) => void;
};

const messageOf = (caught: unknown) => caught instanceof Error ? caught.message : String(caught);

function emit(machine: Machine, event: RunDialogEvent): void {
  dispatch(machine, event);
}

function sourceLoaded(machine: Machine, request: number, snapshot: RerunValuesSnapshot): void {
  const now = machine.live.source;
  if (now.kind !== "rerun" || now.load.state !== "loading" || now.load.request !== request) return;
  if (snapshot.source.runId === now.request.runId && snapshot.source.version === now.request.expectedVersion) {
    try { machine.latest.effects.restoreSource(snapshot); } catch (caught) { emit(machine, { type: "source-failed", request, ...sourceFailure(caught) }); return; }
  }
  emit(machine, { type: "source-loaded", request, snapshot });
}

function loadSource(machine: Machine, fx: RunDialogEffects, request: number): void {
  const source = machine.live.source;
  if (source.kind !== "rerun") return;
  void fx.loadSource(source.request).then(snapshot => sourceLoaded(machine, request, snapshot),
    (caught: unknown) => emit(machine, { type: "source-failed", request, ...sourceFailure(caught) }));
}

function retainAndSubmit(machine: Machine, fx: RunDialogEffects, effect: Extract<RunDialogEffect, { kind: "retain-and-submit" }>): void {
  const { request, command } = effect;
  const threw = () => emit(machine, { type: "submit-threw", request, message: catalogText("COMMAND_DISPATCH_FAILED") });
  let verification: LaunchVerificationPlan | undefined;
  try { verification = fx.retain(command, effect.plan); } catch { threw(); return; }
  emit(machine, { type: "retained", request });
  void fx.submit(command, verification).then(settled => {
    const reply = settled.reply !== undefined && "state" in settled.reply && "commandId" in settled.reply ? settled.reply : undefined;
    machine.outcome = settled;
    try { emit(machine, { type: "submit-settled", request, view: commandAttemptView(settled), ...(reply === undefined ? {} : { reply }) }); }
    finally { machine.outcome = undefined; }
  }).catch(threw);
}

function runEffect(machine: Machine, fx: RunDialogEffects, effect: RunDialogEffect): void {
  switch (effect.kind) {
    case "load-source": loadSource(machine, fx, effect.request); break;
    case "request-plan": {
      const { request, planRequest } = effect;
      void fx.requestPlan(planRequest).then(plan => emit(machine, { type: "plan-settled", request, plan, planRequest }),
        (caught: unknown) => emit(machine, { type: "plan-failed", request, message: messageOf(caught) }));
      break;
    }
    case "retain-and-submit": retainAndSubmit(machine, fx, effect); break;
    case "dismiss-recovery": fx.dismissRecovery(effect.command); break;
    case "feedback": if (machine.outcome !== undefined) fx.feedback(machine.outcome); break;
    case "applied": fx.applied(effect.workflowId, effect.count, effect.workerStartup, effect.runId); break;
    case "close-dialog": fx.closeDialog(); break;
    case "refusal-toast": fx.refusalToast(); break;
    case "check-warnings": {
      const { request } = effect;
      void fx.checkWarnings().then(warning => emit(machine, { type: "warnings-settled", request, warning }),
        (caught: unknown) => emit(machine, { type: "warnings-failed", request, message: messageOf(caught) }));
      break;
    }
    case "auto-start": machine.autoStart = true; break;
  }
}

function dispatch(machine: Machine, event: RunDialogEvent): RunDialogStep {
  const result = runDialogTransition(machine.live, event, heldFingerprint(machine.live, machine.latest.fingerprint));
  if ("refused" in result) return result;
  machine.live = result.next;
  machine.setState(result.next);
  if (result.next.stage !== machine.latest.stage) machine.latest.setStage(result.next.stage);
  const fx = machine.latest.effects;
  for (const effect of result.effects) runEffect(machine, fx, effect);
  return result;
}

export function useRunDialogMachine(input: MachineInput): { readonly state: RunDialogState; readonly send: (event: RunDialogEvent) => RunDialogStep } {
  const [state, setState] = useState<RunDialogState>(() => ({ ...initialRunDialogState, stage: input.stage }));
  const held = useRef<Machine | null>(null);
  held.current ??= { live: state, latest: input, outcome: undefined, autoStart: false, setState };
  const machine = held.current;
  machine.latest = input;
  if (machine.live.stage !== input.stage) machine.live = { ...machine.live, stage: input.stage };
  const send = useCallback((event: RunDialogEvent): RunDialogStep => dispatch(machine, event), [machine]);

  useEffect(() => {
    if (!machine.autoStart) return;
    machine.autoStart = false;
    machine.latest.effects.autoStart();
  });

  return { state: machine.live === state ? state : machine.live, send };
}
