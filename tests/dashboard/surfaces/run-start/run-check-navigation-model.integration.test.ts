// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, StrictMode, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, it, vi } from "vitest";
import type { AppRouteState } from "../../../../src/dashboard/app/navigation/url-state.js";
import { ViewNavigationProvider } from "../../../../src/dashboard/app/navigation/view-navigation.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { useRunCheckNavigation } from "../../../../src/dashboard/surfaces/run-start/run-check-navigation-model.js";
import type { RunChecksState } from "../../../../src/dashboard/surfaces/run-start/run-checks-model.js";
import { useKeepFocusInDialog } from "../../../../src/dashboard/surfaces/run-start/run-dialog-focus.js";
import { useRunLaunch, type RerunLaunchSource } from "../../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { RUN_DIALOG_RERUN_SOURCE } from "../../../support/fixtures/dashboard/run-dialog-story-fixtures.js";
import { FixtureCommandBinding } from "../../../support/helpers/dashboard/command-binding.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";

type Lifecycle = Parameters<typeof useRunCheckNavigation>[2];
type View = Readonly<{
  open?: boolean; hidden?: boolean; checking?: boolean; actorId?: string; nowIso?: string; workflowId?: string;
  stage?: Lifecycle["currentStage"]; source?: RerunLaunchSource; oneClick?: boolean; waiting?: boolean;
}>;

const FIRST_EPOCH = "2026-10-21T16:00:00.000Z";
const MISSING: RunChecksState = { state: "ready", rows: [{ check: "browser.duo-key", title: "Duo security key", description: "Synthetic missing key",
  verdict: "fail", setup: true, fix: { section: "account", label: "Set up Duo", target: "security.duo" } }] };
const h = createRunStartDialogHarness();
const client = h.stubClient({});
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  await h.cleanup();
  document.body.innerHTML = "";
});

function Review({ view, opened }: { view: View; opened: (section: string, target?: string) => void }) {
  const { open = true, hidden = false, checking = false, actorId = h.ACTOR_ID, workflowId = "person-lookup", stage = "Start", source, oneClick, waiting } = view;
  const rerun = source === undefined ? undefined : { source, oneClick };
  const { settleReview, releaseReviewFocus } = useRunCheckNavigation(
    { readOnlyReason: undefined, state: checking ? { state: "checking" } : MISSING, prepareAfterFix: () => undefined, recheck: null },
    { open, hidden, actorId, rerun, settingsFix: { open: opened } },
    { workflowId, installed: true, currentStage: stage, send: () => ({ refused: "not-here" }),
      snapshot: source === undefined ? null : { source: { workflow: workflowId, runId: source.runId, version: source.expectedVersion } },
      view: { ...(waiting === true ? { unattended: "waiting" as const } : {}), recovery: { state: "none" }, activity: { kind: "idle" }, source: { kind: source === undefined ? "start" : "rerun" } } },
  );
  useEffect(settleReview);
  useKeepFocusInDialog(open && !hidden, releaseReviewFocus);
  if (!open || hidden) return null;
  return createElement("div", { role: "dialog", className: "launch-dialog", tabIndex: -1 },
    createElement("button", { className: "ds-dialog-close" }, "Close"),
    createElement("button", { "data-run-check-fix": "browser.duo-key" }, "Set up Duo"));
}

async function mountReview(initial: View, strict = false) {
  const opened = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const mounted = createRoot(host);
  root = mounted;
  const show = async (view: View) => {
    const tree = createElement(DashboardClientProvider, { client, children: createElement(FixtureCommandBinding, {
      actorId: view.actorId ?? h.ACTOR_ID, nowIso: view.nowIso ?? FIRST_EPOCH, children: createElement(Review, { view, opened }) }) });
    await act(async () => mounted.render(strict ? createElement(StrictMode, null, tree) : tree));
  };
  await show(initial);
  return { show, opens: () => opened.mock.calls.length };
}

async function mountFreshReview(strict = false) {
  const review = await mountReview({ stage: "Input" }, strict);
  await review.show({});
  assert.equal(review.opens(), 1);
  return review;
}

const focusedLabel = () => document.activeElement?.textContent;

describe("the return from Account", () => {
  it.each([false, true])("focuses the failed check and does not open Account again, strict = %s", async strict => {
    const review = await mountFreshReview(strict);
    assert.equal(review.opens(), 1);
    await review.show({ hidden: true });
    await review.show({ checking: true });
    await review.show({});
    assert.equal(focusedLabel(), "Set up Duo");
    assert.equal(review.opens(), 1);
  });

  const owners = [{ change: "person", next: { actorId: "second-operator" } }, { change: "authority epoch", next: { nowIso: "2026-10-21T17:00:00.000Z" } }];
  it.each(owners.flatMap(owner => ["before", "after"].map(timing => ({ ...owner, timing }))))(
    "gives a new $change arriving $timing the dialog returns its own first opening", async ({ next, timing }) => {
      const review = await mountFreshReview();
      await review.show({ hidden: true });
      if (timing === "before") await review.show({ ...next, hidden: true });
      else await review.show({ checking: true });
      await review.show({ ...next, checking: true });
      await review.show(next);
      assert.notEqual(focusedLabel(), "Set up Duo");
      assert.equal(review.opens(), 2);
    });

  it.each(["pointerdown", "keydown"])("leaves focus on Close after a deliberate %s while checks run", async type => {
    const review = await mountFreshReview();
    await review.show({ hidden: true });
    await review.show({ checking: true });
    const close = document.querySelector<HTMLElement>(".ds-dialog-close");
    assert.ok(close);
    await act(async () => {
      const target = type === "keydown" ? document.body : close;
      target.dispatchEvent(type === "keydown" ? new KeyboardEvent(type, { key: "Tab", bubbles: true }) : new Event(type, { bubbles: true }));
      close.focus();
    });
    await review.show({});
    assert.equal(focusedLabel(), "Close");
  });
});

it.each(["Shift", "Control", "Alt", "Meta"])("still returns focus to the failed check after %s alone", async key => {
  const review = await mountFreshReview();
  await review.show({ hidden: true });
  await review.show({ checking: true });
  await act(async () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
  await review.show({});
  assert.equal(focusedLabel(), "Set up Duo");
});

describe("the first automatic opening", () => {
  it.each([{}, { source: RUN_DIALOG_RERUN_SOURCE }])("waits after a page reload restores the review %j", async view => {
    const review = await mountReview({ ...view, checking: true });
    await review.show(view);
    assert.equal(review.opens(), 0);
  });

  it.each([
    { name: "a new Start", steps: [{ open: false }, { stage: "Input" }] },
    { name: "a workflow change that keeps the stage", steps: [{ workflowId: "separations", checking: true }], last: { workflowId: "separations" } },
    { name: "a Rerun of another source", steps: [{ source: RUN_DIALOG_RERUN_SOURCE, checking: true }], last: { source: RUN_DIALOG_RERUN_SOURCE } },
    { name: "a one-click Rerun", steps: [{ waiting: true, checking: true }] },
  ] satisfies readonly { name: string; steps: readonly View[]; last?: View }[])("happens after a restored review for $name", async ({ steps, ...rest }) => {
    const review = await mountReview({ checking: true });
    for (const step of steps) await review.show(step);
    await review.show("last" in rest && rest.last !== undefined ? rest.last : {});
    assert.equal(review.opens(), 1);
  });

  it("happens for a one-click Rerun whose dialog mounts at review", async () => {
    const review = await mountReview({ source: RUN_DIALOG_RERUN_SOURCE, oneClick: true });
    assert.equal(review.opens(), 1);
  });
});

it.each([false, true])("starts a Rerun without the stage of an abandoned review, one-click = %s", async oneClick => {
  let seen: AppRouteState = { start: false };
  let launch: ReturnType<typeof useRunLaunch> | undefined;
  function Launcher() {
    launch = useRunLaunch(false, "main");
    return null;
  }
  function Routed() {
    const [route, setRoute] = useState<AppRouteState>({ start: false, view: { launchServed: "person-lookup", launchStage: "Start" } });
    seen = route;
    return createElement(ViewNavigationProvider, { route, setRoute, children: createElement(Launcher) });
  }
  const mounted = createRoot(document.body.appendChild(document.createElement("div")));
  root = mounted;
  await act(async () => mounted.render(createElement(Routed)));
  await act(async () => launch?.openRerun(RUN_DIALOG_RERUN_SOURCE, undefined, oneClick));
  assert.equal(seen.start, true);
  assert.equal(seen.view?.launchStage, undefined);
  assert.equal(seen.view?.launchRerun?.runId, RUN_DIALOG_RERUN_SOURCE.runId);
});
