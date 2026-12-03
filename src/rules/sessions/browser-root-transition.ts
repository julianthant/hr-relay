import { deepFreeze } from "../validation/immutability.js";

export const BROWSER_ROOT_LAUNCH_STATES = deepFreeze(["launching", "open", "closing", "closed", "unknown"] as const);
export type BrowserRootLaunchState = (typeof BROWSER_ROOT_LAUNCH_STATES)[number];
export type BrowserRootLaunchCallback = "opened" | "closing" | "closed" | "uncertain";
export type BrowserRootLaunchEvent =
  | Readonly<{ type: BrowserRootLaunchCallback }>
  | Readonly<{
    type: "recover";
    launchDigest: string;
    observation: Readonly<{ priorLaunchDigest: string; phase: "probing" | "observed" | "deleting" }> | undefined;
  }>;

type BrowserRootLaunchTransition =
  | Readonly<{ state: BrowserRootLaunchState }>
  | Readonly<{ refused: "wrong-state"; state: BrowserRootLaunchState; event: BrowserRootLaunchCallback }>
  | Readonly<{ refused: "native-proof-required" }>;

type CallbackRow = Partial<Record<BrowserRootLaunchCallback, BrowserRootLaunchState>>;
const callbacks: Readonly<Record<BrowserRootLaunchState, Readonly<CallbackRow>>> = deepFreeze({
  launching: { opened: "open", closing: "closing", uncertain: "unknown" },
  open: { closing: "closing", uncertain: "unknown" },
  closing: { closing: "closing", closed: "closed", uncertain: "unknown" },
  closed: {},
  unknown: {},
});

export function transitionBrowserRootLaunch(state: BrowserRootLaunchState, event: BrowserRootLaunchEvent): BrowserRootLaunchTransition {
  if (event.type === "recover") {
    const observation = event.observation;
    return observation?.phase === "observed" && observation.priorLaunchDigest === event.launchDigest
      ? { state: "closed" } : { refused: "native-proof-required" };
  }
  const next = callbacks[state][event.type];
  return next === undefined ? { refused: "wrong-state", state, event: event.type } : { state: next };
}
