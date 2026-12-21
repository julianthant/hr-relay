import { useCallback, useEffect, useRef, useState } from "react";
import type { RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import type { CommandOutcome } from "../../app/commands/command-executor.js";
import { commandAttemptView } from "../../app/commands/command-outcome.js";
import type { RunDialogEffect, RunDialogEffects, RunDialogEvent, RunDialogState, RunDialogStep, RunStartStage } from "./run-dialog-model.js";
import { runDialogTransition } from "./run-dialog-transition.js";
import { catalogText, heldFingerprint, initialRunDialogState } from "./run-dialog-state.js";
import type { LaunchVerificationPlan } from "./run-launch-recovery.js";
import { sourceFailure } from "./run-source-failure.js";

type MachineInput = Readonly<{ stage: RunStartStage; setStage: (stage: RunStartStage) => void; fingerprint: string; effects: RunDialogEffects; open?: boolean }>;

type Machine = {
  live: RunDialogState;
  latest: MachineInput;
  outcome: CommandOutcome | undefined;
  autoStart: boolean;
  checking?: AbortController;
  readonly setState: (state: RunDialogState) => void;
};

const messageOf = (caught: unknown) => caught instanceof Error ? caught.message : String(caught);

function sourceLoaded(machine: Machine, request: number, snapshot: RerunValuesSnapshot): void {
  const now = machine.live.source;
  if (now.kind !== "rerun" || now.load.state !== "loading" || now.load.request !== request) return;
  if (snapshot.source.runId === now.request.runId && snapshot.source.version === now.request.expectedVersion) {
    try {
      machine.latest.effects.restoreSource(snapshot);
    } catch (caught) {
      dispatch(machine, { type: "source-failed", request, ...sourceFailure(caught) });
      return;
    }
  }
  dispatch(machine, { type: "source-loaded", request, snapshot });
}

function retainAndSubmit(machine: Machine, fx: RunDialogEffects, effect: Extract<RunDialogEffect, { kind: "retain-and-submit" }>): void {
  const { request, command } = effect;
  const threw = () => dispatch(machine, { type: "submit-threw", request, message: catalogText("COMMAND_DISPATCH_FAILED") });
  let verification: LaunchVerificationPlan | undefined;
  try {
    verification = fx.retain(command, effect.plan);
  } catch {
    threw();
    return;
  }
  dispatch(machine, { type: "retained", request, ...(verification?.rehire === undefined ? {} : { checkOnly: true }) });
  void fx.submit(command, verification).then(settled => {
    const reply = settled.reply !== undefined && "state" in settled.reply && "commandId" in settled.reply ? settled.reply : undefined;
    machine.outcome = settled;
    try { dispatch(machine, { type: "submit-settled", request, view: commandAttemptView(settled), ...(reply === undefined ? {} : { reply }) }); }
    finally { machine.outcome = undefined; }
  }).catch(threw);
}

function checkStart(machine: Machine, fx: RunDialogEffects, { request, command }: Extract<RunDialogEffect, { kind: "check-start" }>): void {
  const check = new AbortController();
  machine.checking = check;
  void fx.checkStart(command, check.signal).catch(() => undefined).then(opening => {
    if (check.signal.aborted) return;
    if (machine.latest.open === false) opening = undefined;
    if (opening !== undefined) {
      try { fx.dismissRecovery(command); }
      catch { opening = undefined; }
    }
    dispatch(machine, { type: "start-checked", request, ...(opening === undefined ? {} : { opening }) });
  });
}

function runEffect(machine: Machine, fx: RunDialogEffects, effect: RunDialogEffect): void {
  switch (effect.kind) {
    case "load-source": {
      const { request } = effect, source = machine.live.source;
      if (source.kind === "rerun") void fx.loadSource(source.request).then(snapshot => sourceLoaded(machine, request, snapshot),
        (caught: unknown) => dispatch(machine, { type: "source-failed", request, ...sourceFailure(caught) }));
      break;
    }
    case "request-plan": {
      const { request, planRequest } = effect;
      void fx.requestPlan(planRequest).then(plan => dispatch(machine, { type: "plan-settled", request, plan, planRequest }),
        (caught: unknown) => dispatch(machine, { type: "plan-failed", request, message: messageOf(caught) }));
      break;
    }
    case "retain-and-submit": retainAndSubmit(machine, fx, effect);
      break;
    case "check-start": checkStart(machine, fx, effect); break;
    case "dismiss-recovery": fx.dismissRecovery(effect.command); break;
    case "feedback": if (machine.outcome !== undefined) fx.feedback(machine.outcome);
      break;
    case "applied": fx.applied(effect.workflowId, effect.count, effect.workerStartup, effect.runId); break;
    case "recovered": fx.recovered(effect.workflowId, effect.opening); break;
    case "close-dialog": fx.closeDialog(); break;
    case "refusal-toast": fx.refusalToast(); break;
    case "check-warnings": {
      const { request } = effect;
      void fx.checkWarnings().then(warning => dispatch(machine, { type: "warnings-settled", request, warning }),
        (caught: unknown) => dispatch(machine, { type: "warnings-failed", request, message: messageOf(caught) }));
      break;
    }
    case "auto-start": machine.autoStart = true;
      break;
  }
}

function dispatch(machine: Machine, event: RunDialogEvent): RunDialogStep {
  const result = runDialogTransition(machine.live, event, heldFingerprint(machine.live, machine.latest.fingerprint));
  if ("refused" in result) return result;
  const fx = machine.latest.effects;
  for (const effect of result.effects) if (effect.kind === "dismiss-recovery" && effect.beforeTransition) runEffect(machine, fx, effect);
  if (result.next.activity.kind !== "checking-start" && machine.checking !== undefined) {
    machine.checking.abort();
    delete machine.checking;
  }
  machine.live = result.next;
  machine.setState(result.next);
  if (result.next.stage !== machine.latest.stage) machine.latest.setStage(result.next.stage);
  for (const effect of result.effects) if (effect.kind !== "dismiss-recovery" || !effect.beforeTransition) runEffect(machine, fx, effect);
  return result;
}

export function useRunDialogMachine(input: MachineInput) {
  const [state, setState] = useState<RunDialogState>(() => ({ ...initialRunDialogState, stage: input.stage }));
  const held = useRef<Machine | null>(null);
  held.current ??= { live: state, latest: input, outcome: undefined, autoStart: false, setState };
  const machine = held.current;
  machine.latest = input;
  if (machine.live.stage !== input.stage) machine.live = { ...machine.live, stage: input.stage };
  const send = useCallback((event: RunDialogEvent): RunDialogStep => dispatch(machine, event), [machine]);
  const cancelCheck = useCallback(() => machine.checking?.abort(), [machine]);

  useEffect(() => {
    if (machine.latest.open === false && machine.live.activity.kind === "checking-start") dispatch(machine, { type: "binding-changed" });
    if (!machine.autoStart) return;
    machine.autoStart = false;
    machine.latest.effects.autoStart();
  });

  return { state: machine.live === state ? state : machine.live, send, cancelCheck };
}
