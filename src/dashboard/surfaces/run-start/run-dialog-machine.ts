import { useCallback, useEffect, useRef, useState } from "react";
import type { RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import type { CommandOutcome } from "../../app/commands/command-executor.js";
import { commandAttemptView } from "../../app/commands/command-outcome.js";
import type { RunDialogEffect, RunDialogEffects, RunDialogEvent, RunDialogState, RunDialogStep, RunStartStage } from "./run-dialog-model.js";
import { launchReceipt } from "./run-launch-readback.js";
import { runDialogTransition } from "./run-dialog-transition.js";
import { catalogText, heldFingerprint, initialRunDialogState, stillSubmitting } from "./run-dialog-state.js";
import { sourceFailure } from "./run-source-failure.js";

type MachineInput = Readonly<{ stage: RunStartStage; setStage: (stage: RunStartStage) => void; fingerprint: string; effects: RunDialogEffects }>;

type Machine = {
  live: RunDialogState;
  latest: MachineInput;
  outcome: CommandOutcome | undefined;
  autoStart: boolean;
  mounted: boolean;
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

function submit(machine: Machine, fx: RunDialogEffects, effect: Extract<RunDialogEffect, { kind: "submit" }>): void {
  const { request } = effect;
  const wanted = () => machine.mounted && stillSubmitting(machine.live, request);
  void fx.submit(effect, wanted, waiting => dispatch(machine, { type: "submit-unanswered", request, waiting })).then(settled => {
    const reply = settled.reply !== undefined && "state" in settled.reply && "commandId" in settled.reply ? settled.reply : undefined;
    machine.outcome = settled;
    try { dispatch(machine, { type: "submit-settled", request, view: commandAttemptView(settled), ...(reply === undefined ? {} : { reply }) }); }
    finally { machine.outcome = undefined; }
  }).catch(() => dispatch(machine, { type: "submit-threw", request, message: catalogText("COMMAND_DISPATCH_FAILED") }));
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
    case "submit":
      submit(machine, fx, effect);
      break;
    case "feedback": if (machine.outcome !== undefined) fx.feedback(machine.outcome);
      break;
    case "applied":
      fx.applied(effect.workflowId, effect.count, effect.runId, launchReceipt(machine.outcome));
      break;
    case "close-dialog": fx.closeDialog(); break;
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
  machine.live = result.next;
  machine.setState(result.next);
  if (result.next.stage !== machine.latest.stage) machine.latest.setStage(result.next.stage);
  const fx = machine.latest.effects;
  for (const effect of result.effects) runEffect(machine, fx, effect);
  return result;
}

export function useRunDialogMachine(input: MachineInput) {
  const [state, setState] = useState<RunDialogState>(() => ({ ...initialRunDialogState, stage: input.stage }));
  const held = useRef<Machine | null>(null);
  held.current ??= { live: state, latest: input, outcome: undefined, autoStart: false, mounted: true, setState };
  const machine = held.current;
  machine.latest = input;
  if (machine.live.stage !== input.stage) machine.live = { ...machine.live, stage: input.stage };
  const fingerprint = heldFingerprint(machine.live, input.fingerprint);
  const [draft, setDraft] = useState<{ fingerprint: string; problem: string | null }>({ fingerprint, problem: null });
  if (draft.fingerprint !== fingerprint) {
    const reset = runDialogTransition(machine.live, { type: "draft-changed" }, fingerprint);
    if ("refused" in reset) throw new Error("RUN_DIALOG_DRAFT_RESET_REFUSED");
    machine.live = reset.next;
    setDraft({ fingerprint, problem: null });
  }
  const send = useCallback((event: RunDialogEvent): RunDialogStep => dispatch(machine, event), [machine]);

  useEffect(() => {
    machine.mounted = true;
    if (machine.autoStart) {
      machine.autoStart = false;
      machine.latest.effects.autoStart();
    }
    return () => { machine.mounted = false; };
  });

  return {
    state: machine.live, send, fingerprint,
    requestProblem: draft.fingerprint === fingerprint ? draft.problem : null,
    setRequestProblem: (problem: string) => setDraft({ fingerprint, problem }),
  };
}
