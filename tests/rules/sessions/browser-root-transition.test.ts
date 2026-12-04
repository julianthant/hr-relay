import assert from "node:assert/strict";
import { it } from "vitest";
import {
  BROWSER_ROOT_LAUNCH_STATES,
  transitionBrowserRootLaunch,
  type BrowserRootLaunchEvent,
  type BrowserRootLaunchState,
} from "../../../src/rules/sessions/browser-root-transition.js";

const callbacks = ["opened", "closing", "closed", "uncertain"] as const;
const legalCallbacks: Record<BrowserRootLaunchState, Partial<Record<(typeof callbacks)[number], BrowserRootLaunchState>>> = {
  launching: { opened: "open", closing: "closing", uncertain: "unknown" },
  open: { closing: "closing", uncertain: "unknown" },
  closing: { closing: "closing", closed: "closed", uncertain: "unknown" },
  closed: {},
  unknown: {},
};

it.each(BROWSER_ROOT_LAUNCH_STATES)("admits only legal callbacks while %s", state => {
  for (const type of callbacks) {
    const next = legalCallbacks[state][type];
    assert.deepEqual(transitionBrowserRootLaunch(state, { type }),
      next === undefined ? { refused: "wrong-state", state, event: type } : { state: next }, type);
  }
});

const launchDigest = "a".repeat(64);
const observed = { phase: "observed", priorLaunchDigest: launchDigest } as const;
const recovered = { type: "recover", launchDigest, observation: observed } as const;

it.each(BROWSER_ROOT_LAUNCH_STATES)("settles a %s launch with native proof for that exact launch", state => {
  assert.deepEqual(transitionBrowserRootLaunch(state, recovered), { state: "closed" });
});

it("refuses missing, pending, and mismatched native observations", () => {
  const observations: Extract<BrowserRootLaunchEvent, { type: "recover" }>["observation"][] = [
    undefined,
    { ...observed, phase: "probing" },
    { ...observed, phase: "deleting" },
    { ...observed, priorLaunchDigest: "b".repeat(64) },
  ];
  for (const observation of observations) {
    assert.deepEqual(transitionBrowserRootLaunch("unknown", { ...recovered, observation }),
      { refused: "native-proof-required" });
  }
});
