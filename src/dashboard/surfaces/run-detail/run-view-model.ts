import { useRef, useState } from "react";
import { ClipboardList, ScrollText } from "lucide-react";
import { DASHBOARD_LOGS_REGION_ID } from "../settings/settings-model.js";
import type { LogDecision } from "./logs/log-decision-model.js";
import type { DecisionArrival, LogStep } from "./logs/log-feed-model.js";

export type RunView = "data" | "logs";
export type RunViewControls = Readonly<{ view: RunView; covered: boolean; onView: (view: RunView) => void }>;
export const OTHER_VIEW = {
  data: { view: "logs", label: "View logs", Icon: ScrollText },
  logs: { view: "data", label: "View data", Icon: ClipboardList },
} as const;

export function keepPanelFocus(node: HTMLElement | null) {
  return () => {
    if (node?.contains(document.activeElement)) node.closest<HTMLElement>(`#${DASHBOARD_LOGS_REGION_ID}`)?.focus({ preventScroll: true });
  };
}

const UNRESOLVED: ReadonlySet<LogDecision["state"]> = new Set(["parked", "review", "unconfirmed"]);

function waits({ answered, served, state }: LogDecision): boolean {
  if (answered !== undefined || served?.type === "paused") return false;
  return UNRESOLVED.has(state) || Boolean(served?.options.length);
}

export function waitingDecisions(steps: readonly LogStep[]): readonly Readonly<{ key: string; stepId: string }>[] {
  return steps.flatMap(step => step.entries.flatMap(entry => entry.kind === "decision" && waits(entry.decision)
    ? [{ key: JSON.stringify([step.id, entry.id, entry.decision.writeKey, entry.decision.attempt, entry.decision.served?.type]), stepId: step.id }] : []));
}

type ViewState = Readonly<{ view: RunView; seen: ReadonlySet<string>; openedLogs?: boolean; linked?: string; arrival?: DecisionArrival }>;

const FIRST_VIEW: ViewState = { view: "data", seen: new Set() };

function nextView(state: ViewState, waiting: ReturnType<typeof waitingDecisions>, linked: string | undefined): ViewState {
  const arrived = waiting.findLast(({ key }) => !state.seen.has(key));
  if (arrived === undefined && linked === state.linked) return state;
  const seen = new Set([...state.seen, ...waiting.map(({ key }) => key)]);
  if (arrived === undefined) return { ...state, seen, linked, view: linked === undefined ? state.view : "logs" };
  const moves = state.view === "data" && linked === state.linked;
  return { ...state, seen, linked, view: "logs", arrival: moves ? { stepId: arrived.stepId, count: (state.arrival?.count ?? 0) + 1 } : state.arrival };
}

export function useRunViewState(epoch: object, identity: string | undefined) {
  const owner = useRef({ epoch, identity, key: 0, current: FIRST_VIEW });
  const previous = owner.current;
  if (previous.epoch !== epoch || identity !== undefined && previous.identity !== identity) {
    owner.current = { epoch, identity, key: previous.key + 1, current: FIRST_VIEW };
  }
  return owner.current;
}

export function useRunView(steps: readonly LogStep[], linkedStepId: string | undefined, openOnLogs: boolean, shared?: ReturnType<typeof useRunViewState>) {
  const [held, setHeld] = useState(() => shared?.current ?? FIRST_VIEW);
  const waiting = waitingDecisions(steps);
  const opened: ViewState = openOnLogs && !held.openedLogs ? { ...held, openedLogs: true, view: "logs" } : held;
  const state = nextView(opened, waiting, linkedStepId);
  if (state !== held) setHeld(state);
  if (shared !== undefined) shared.current = { view: state.view, seen: state.seen, openedLogs: state.openedLogs, linked: state.linked };
  return {
    view: state.view, arrival: state.arrival, waitingStepId: waiting.at(-1)?.stepId,
    show: (view: RunView) => setHeld(current => ({ ...current, view })),
  };
}
