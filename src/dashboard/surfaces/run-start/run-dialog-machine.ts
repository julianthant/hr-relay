import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import { DashboardClientError } from "../../client/errors.js";
import type { CommandOutcome } from "../../app/commands/command-executor.js";
import { commandAttemptView } from "../../app/commands/command-outcome.js";
import type { RunDialogEffect, RunDialogEffects, RunDialogEvent, RunDialogState, RunDialogStep, RunStartStage } from "./run-dialog-model.js";
import { runDialogTransition } from "./run-dialog-transition.js";
import { catalogText, cleared, heldFingerprint, IDLE, initialRunDialogState, stillSubmitting } from "./run-dialog-state.js";
import { useLaunchMounted } from "./run-launch-model.js";
import { sourceFailure } from "./run-source-failure.js";

type SourceOwner = Readonly<{ rerunSource: Parameters<RunDialogEffects["loadSource"]>[0] }>;
type MachineInput = Readonly<{ commitBinding?: () => void; sourceOwner?: SourceOwner | undefined;
  stage: RunStartStage; setStage: (stage: RunStartStage) => void; fingerprint: string; effects: RunDialogEffects }>;

type Machine = {
  live: RunDialogState;
  latest: MachineInput;
  outcome: CommandOutcome | undefined;
  autoStart: boolean;
  readonly mounted: ReturnType<typeof useLaunchMounted>;
  connected: boolean;
  droppedSource?: RunDialogState["source"];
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
  const wanted = () => machine.mounted.current && stillSubmitting(machine.live, request);
  void fx.submit(effect, wanted, waiting => dispatch(machine, { type: "submit-unanswered", request, waiting })).then(settled => {
    const reply = settled.reply !== undefined && "state" in settled.reply && "commandId" in settled.reply ? settled.reply : undefined;
    machine.outcome = settled;
    try { dispatch(machine, { type: "submit-settled", request, view: commandAttemptView(settled), ...(reply === undefined ? {} : { reply }) }); }
    finally { machine.outcome = undefined; }
  }).catch(() => dispatch(machine, { type: "submit-threw", request, message: catalogText("COMMAND_DISPATCH_FAILED") }));
}

function loadSource(machine: Machine, fx: RunDialogEffects, request: number): void {
  const { source } = machine.live;
  const { sourceOwner } = machine.latest;
  if (source.kind !== "rerun" || sourceOwner?.rerunSource !== source.request) return;
  const wanted = () => {
    if (machine.latest.sourceOwner !== sourceOwner || machine.live.source !== source) return false;
    if (!machine.connected) machine.droppedSource = source;
    return machine.droppedSource !== source;
  };
  void fx.loadSource(source.request, wanted).then(snapshot => {
    if (wanted()) sourceLoaded(machine, request, snapshot);
  }, (caught: unknown) => {
    if (wanted()) dispatch(machine, { type: "source-failed", request, ...sourceFailure(caught) });
  });
}

function runEffect(machine: Machine, fx: RunDialogEffects, effect: RunDialogEffect): void {
  switch (effect.kind) {
    case "load-source":
      loadSource(machine, fx, effect.request);
      break;
    case "request-plan": {
      const { request, planRequest } = effect;
      void fx.requestPlan(planRequest).then(plan => dispatch(machine, { type: "plan-settled", request, plan, planRequest }),
        (caught: unknown) => dispatch(machine, { type: "plan-failed", request, message: messageOf(caught), code: caught instanceof DashboardClientError ? caught.code : undefined }));
      break;
    }
    case "submit":
      submit(machine, fx, effect);
      break;
    case "feedback": if (machine.outcome !== undefined) fx.feedback(machine.outcome);
      break;
    case "applied": fx.applied(effect.workflowId, effect.count, effect.workerStartup, effect.runId); break;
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
  if (!machine.mounted.current) return { refused: "superseded" };
  const result = runDialogTransition(machine.live, event, heldFingerprint(machine.live, machine.latest.fingerprint));
  if ("refused" in result) return result;
  machine.live = result.next;
  machine.setState(result.next);
  if (result.next.stage !== machine.latest.stage) machine.latest.setStage(result.next.stage);
  const fx = machine.latest.effects;
  for (const effect of result.effects) runEffect(machine, fx, effect);
  return result;
}

function presentedState(machine: Machine, input: MachineInput): RunDialogState {
  const { live, latest } = machine;
  const state = live.stage === input.stage ? live : { ...live, stage: input.stage };
  if (state.source.kind !== "rerun") return state;
  if (latest.sourceOwner === input.sourceOwner && machine.droppedSource !== state.source) return state;
  const next = cleared({
    ...state, activity: state.activity.kind === "submitting" ? state.activity : IDLE,
    detached: state.detached.filter(entry => entry.kind === "submitting"),
  }, ["unattended", "shown", "problem", "warningsFor"]);
  if (input.sourceOwner?.rerunSource !== state.source.request) return { ...next, source: { kind: "start" } };
  if (state.source.load.state === "failed" && !state.source.load.retryable) return next;
  return { ...next, source: { ...state.source, load: {
    state: "failed", message: catalogText("DASHBOARD_AUTHORITY_REPLACED"), retryable: true, expired: true,
  } } };
}

export function useRunDialogMachine(input: MachineInput): { readonly state: RunDialogState; readonly send: (event: RunDialogEvent) => RunDialogStep } {
  const [state, setState] = useState<RunDialogState>(() => ({ ...initialRunDialogState, stage: input.stage }));
  const mounted = useLaunchMounted();
  const held = useRef<Machine | null>(null);
  held.current ??= { live: state, latest: input, outcome: undefined, autoStart: false, mounted, connected: false, setState };
  const machine = held.current;
  const presented = presentedState(machine, input);
  const send = useCallback((event: RunDialogEvent): RunDialogStep => dispatch(machine, event), [machine]);

  useLayoutEffect(() => {
    input.commitBinding?.();
    if (machine.latest.sourceOwner !== input.sourceOwner) machine.autoStart = false;
    machine.live = presentedState(machine, input);
    if (machine.droppedSource !== undefined) {
      if (presented.source === machine.droppedSource) machine.setState(machine.live);
      delete machine.droppedSource;
    }
    machine.latest = input;
    machine.connected = true;
    if (machine.autoStart) queueMicrotask(() => {
      if (!machine.connected || machine.latest !== input || !machine.autoStart) return;
      machine.autoStart = false;
      input.effects.autoStart();
    });
    return () => { machine.connected = false; };
  });

  return { state: presented, send };
}
