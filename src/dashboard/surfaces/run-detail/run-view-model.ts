import { useState } from "react";
import type { LogDecision } from "./logs/log-decision-model.js";
import type { DecisionArrival, LogStep } from "./logs/log-feed-model.js";

export type RunView = "data" | "logs";
export const RUN_VIEWS: readonly { value: RunView; label: string }[] = [{ value: "data", label: "Data" }, { value: "logs", label: "Logs" }];

const UNRESOLVED: ReadonlySet<LogDecision["state"]> = new Set(["parked", "review", "unconfirmed"]);

function waits({ answered, served, state }: LogDecision): boolean {
  if (answered !== undefined || served?.type === "paused") return false;
  return UNRESOLVED.has(state) || Boolean(served?.options.length);
}

export function waitingDecisions(steps: readonly LogStep[]): readonly Readonly<{ key: string; stepId: string }>[] {
  return steps.flatMap(step => step.entries.flatMap(entry => entry.kind === "decision" && waits(entry.decision)
    ? [{ key: JSON.stringify([step.id, entry.id, entry.decision.writeKey, entry.decision.attempt, entry.decision.served?.type]), stepId: step.id }] : []));
}

type ViewState = Readonly<{ view: RunView; seen: ReadonlySet<string>; linked?: string; arrival?: DecisionArrival }>;

const FIRST_VIEW: ViewState = { view: "data", seen: new Set() };

function nextView(state: ViewState, waiting: ReturnType<typeof waitingDecisions>, linked: string | undefined): ViewState {
  const arrived = waiting.findLast(({ key }) => !state.seen.has(key));
  if (arrived === undefined && linked === state.linked) return state;
  const seen = new Set([...state.seen, ...waiting.map(({ key }) => key)]);
  if (arrived === undefined) return { ...state, seen, linked, view: linked === undefined ? state.view : "logs" };
  const moves = state.view === "data" && linked === state.linked;
  return { seen, linked, view: "logs", arrival: moves ? { stepId: arrived.stepId, count: (state.arrival?.count ?? 0) + 1 } : state.arrival };
}

export function useRunView(steps: readonly LogStep[], linkedStepId: string | undefined) {
  const [held, setHeld] = useState(FIRST_VIEW);
  const waiting = waitingDecisions(steps);
  const state = nextView(held, waiting, linkedStepId);
  if (state !== held) setHeld(state);
  return {
    view: state.view, arrival: state.arrival, waitingStepId: waiting.at(-1)?.stepId,
    show: (view: RunView) => setHeld(current => ({ ...current, view })),
  };
}
