// @vitest-environment jsdom
import { sessionsSampleHarness } from "../../../support/fixtures/dashboard/sessions-sample.js";
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { ToastContext, type ToastContextValue } from "../../../../src/dashboard/ds/primitives/toast-model.js";
import { useSessions } from "../../../../src/dashboard/surfaces/sessions/use-sessions.js";
import { ToastProvider, TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { SessionPanel } from "../../../support/helpers/dashboard/sessions-host.js";
import { servedFixtureSources } from "../../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { FIXTURE_START_PICKER_BOOTSTRAP as SERVED_CATALOG_BOOTSTRAP } from "../../../support/helpers/dashboard/mock-world/fixture-start.js";
import { launchWorkflows as launchServedWorkflows } from "../../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { parseWorkflows as parseServedWorkflows } from "../../../../src/dashboard/surfaces/shell/shell-model.js";
import { buildWorkflowCatalog as buildServedCatalog } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
const SERVED_FIXTURE = launchServedWorkflows(parseServedWorkflows(SERVED_CATALOG_BOOTSTRAP.workflows));
const SERVED_CATALOG = buildServedCatalog(SERVED_FIXTURE, servedFixtureSources(SERVED_FIXTURE));

const catalog = SERVED_CATALOG;
let root: Root | undefined;
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  window.history.replaceState(null, "", "/");
  vi.useRealTimers();
});

function assertRefusedAdd(panel: Element, trigger: HTMLButtonElement) {
  assert.equal(panel.querySelector('[role="alert"]')?.textContent, undefined, "a refusal is a toast, not an inline panel");
  assert.deepEqual([...document.querySelectorAll('[data-slot="toast-title"]')].map(title => title.textContent), ["Worker control was refused"]);
  assert.equal(panel.querySelectorAll("article").length, 0);
  assert.equal(trigger.disabled, false);
}

it.each(["normal", "refused", "uncertain"] as const)("shows add progress in the panel and success and refusal in toasts and settles a %s add without the operator", async outcome => {
  vi.useFakeTimers();
  window.history.replaceState(null, "", `/?sessionsPreview=empty${outcome === "normal" ? "" : `&workerCommandPreview=${outcome}`}`);
  const host = document.createElement("div"); document.body.append(host);
  root = createRoot(host);
  const render = () => root?.render(createElement(TooltipProvider, null, createElement(ToastProvider, null, createElement(SessionPanel, { catalog, harness: sessionsSampleHarness, open: true, onOpenChange() {} }))));
  await act(async () => render());
  const panel = host.querySelector('section[aria-label="Session Panel"]'); assert(panel);
  const trigger = host.querySelector('button[aria-label="Add workers"]'); assert(trigger instanceof HTMLButtonElement);
  const progress = panel.querySelector(':scope > p[aria-live="polite"]');
  assert.ok(progress);
  const checkProgress = (pending: boolean) => {
    assert.ok(panel.isConnected && panel.querySelector(':scope > p[aria-live="polite"]') === progress);
    const statuses = panel.querySelectorAll('[role="status"]');
    assert.equal(statuses.length, pending ? 1 : 0);
    assert.equal(progress.getAttribute("role"), pending ? "status" : null);
    if (pending) assert.ok(statuses[0] === progress);
  };
  checkProgress(false);
  assert.equal(progress.textContent, "", "the status line is in the page before there is anything to announce");
  await act(async () => { trigger.focus(); trigger.click(); });
  const confirm = [...document.querySelectorAll('[role="dialog"] button')].find(button => /^Add \d+ workers?$/.test(button.textContent ?? ""));
  assert(confirm instanceof HTMLButtonElement);
  await act(async () => { confirm.focus(); confirm.click(); });
  assert.equal(document.querySelector('[role="dialog"]') === null, true);
  assert.doesNotMatch(panel.textContent ?? "", /Adding workers|Workers added/);
  assert.equal(document.querySelectorAll('[data-slot="toast-title"]').length, 0, "progress is never a toast");
  assert.equal(panel.querySelectorAll('ul[aria-label="Workers being added"] li[aria-busy]').length, 1, "the panel shows one pending card");
  assert.equal(panel.querySelector("[data-session-strip]")?.firstElementChild?.getAttribute("aria-label"), "Workers being added", "the pending card is first in the strip");
  assert.doesNotMatch(panel.textContent ?? "", /No workers yet/);
  checkProgress(true);
  assert.match(progress.textContent ?? "", /^Starting a worker for .+\.$/u, "the pending add is announced");
  assert.equal(trigger.disabled, true);
  assert.equal(trigger.getAttribute("aria-busy"), "true");
  await act(async () => vi.advanceTimersByTimeAsync(600));
  assert.doesNotMatch(panel.textContent ?? "", /Adding workers|Workers added/);
  if (outcome === "uncertain") await act(async () => vi.advanceTimersByTimeAsync(1500));
  checkProgress(false);
  assert.equal(progress.textContent, "", "a settled add leaves nothing to announce");
  assert.equal(trigger.hasAttribute("aria-busy"), false);
  assert.doesNotMatch(panel.textContent ?? "", /Check outcome|uncertain|Response unavailable/, "an unknown outcome is read back, never shown");
  if (outcome === "refused") {
    assertRefusedAdd(panel, trigger);
    return;
  }
  assert.equal(panel.querySelector('[role="alert"]') === null, true);
  assert.equal(document.querySelector('[data-slot="toast-title"]')?.textContent, outcome === "uncertain" ? undefined : "Workers added");
  assert.equal(panel.querySelectorAll("article").length, 1, "the read-back confirms the addition once");
  assert.equal(trigger.disabled, false);
  await act(async () => render());
  assert.equal(document.querySelectorAll('[data-slot="toast-title"]').length, outcome === "uncertain" ? 0 : 1, "rerender does not repeat confirmed feedback");
});

it("drops add progress when the panel unmounts and ignores its late settlement", async () => {
  vi.useFakeTimers();
  window.history.replaceState(null, "", "/?sessionsPreview=empty");
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  let shown = true;
  const render = () => root?.render(createElement(TooltipProvider, null, createElement(ToastProvider, null, shown ? createElement(SessionPanel, { catalog, harness: sessionsSampleHarness, open: true, onOpenChange() {} }) : null)));
  await act(async () => render());
  const trigger = host.querySelector('button[aria-label="Add workers"]'); assert(trigger instanceof HTMLButtonElement);
  await act(async () => trigger.click());
  const confirm = [...document.querySelectorAll('[role="dialog"] button')].find(button => /^Add \d+ workers?$/.test(button.textContent ?? "")); assert(confirm instanceof HTMLButtonElement);
  await act(async () => confirm.click());
  assert.equal(document.querySelector('[data-slot="toast-title"]') === null, true, "progress is never a toast");
  assert.equal(host.querySelectorAll('li[aria-busy]').length, 1);
  shown = false; await act(async () => render());
  assert.equal(document.querySelector('[data-slot="toast-title"]') === null, true);
  await act(async () => vi.advanceTimersByTimeAsync(600));
  assert.equal(document.querySelector('[data-slot="toast-title"]') === null, true, "late confirmation cannot recreate a toast");
});

it.each(["normal", "refused"] as const)("reports each %s Add once to the current toast callback even when it changes", async outcome => {
  vi.useFakeTimers();
  window.history.replaceState(null, "", `/?sessionsPreview=empty${outcome === "normal" ? "" : `&workerCommandPreview=${outcome}`}`);
  root = createRoot(document.createElement("div"));
  const calls: Parameters<ToastContextValue["toast"]>[0][] = [];
  let add: () => void;
  function Harness() {
    const { commands, addable } = useSessions({ catalog, harness: sessionsSampleHarness });
    const workflow = addable[0];
    assert(workflow);
    add = () => commands.add(workflow.id, 1);
    return null;
  }
  const render = (toast: ToastContextValue["toast"]) => root?.render(createElement(ToastContext.Provider,
    { value: { toast, dismiss() {} } }, createElement(Harness)));
  const previous = vi.fn(() => "previous");
  await act(async () => render(previous));
  await act(async () => add());
  await act(async () => render(value => String(calls.push(value))));
  assert.equal(calls.length, 0);
  await act(async () => vi.advanceTimersByTimeAsync(600));
  const expected = outcome === "normal" ? { tone: "success", title: "Workers added" }
    : { tone: "danger", title: "Worker control was refused", duration: 6000 };
  assert.equal(previous.mock.calls.length, 0);
  assert.deepEqual(calls, [expected]);
  await act(async () => render(value => String(calls.push(value))));
  assert.deepEqual(calls, [expected]);
  await act(async () => add());
  await act(async () => vi.advanceTimersByTimeAsync(600));
  assert.deepEqual(calls, [expected, expected]);
  await act(async () => add());
  await act(async () => root?.render(null));
  await act(async () => render(value => String(calls.push(value))));
  await act(async () => vi.advanceTimersByTimeAsync(600));
  assert.deepEqual(calls, [expected, expected], "the prior mount cannot report its late result");
});

it("keeps one announcement region while an Add is cancelled, pending, refused, collapsed and reopened", async () => {
  vi.useFakeTimers();
  window.history.replaceState(null, "", "/?sessionsPreview=empty&workerCommandPreview=refused");
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const show = (open: boolean) => act(async () => root?.render(createElement(TooltipProvider, null, createElement(ToastProvider, null,
    createElement(SessionPanel, { catalog, harness: sessionsSampleHarness, open, onOpenChange() {} })))));
  const press = async (find: () => Element | null | undefined) => {
    const button = find();
    assert.ok(button instanceof HTMLButtonElement);
    await act(async () => button.click());
    await act(async () => vi.advanceTimersByTimeAsync(50));
  };
  const trigger = () => host.querySelector('button[aria-label="Add workers"]');
  const toggle = () => host.querySelector('button[aria-controls="sessions-console-body"]');
  const choice = (name: RegExp) => () => [...document.querySelectorAll('[role="dialog"] button')].find(button => name.test(button.textContent ?? ""));
  const region = () => host.querySelector('section[aria-label="Session Panel"] > p[aria-live="polite"]');
  await show(true);
  const original = region();
  assert.ok(original);
  const check = (message: RegExp) => {
    assert.ok(region() === original, "the announcement region is never replaced");
    assert.match(original.textContent ?? "", message);
    const statuses = host.querySelectorAll('section[aria-label="Session Panel"] [role="status"]');
    assert.equal(statuses.length, original.textContent === "" ? 0 : 1);
  };
  const reopen = async (message: RegExp) => {
    await press(toggle);
    check(message);
    await show(false);
    check(message);
    await show(true);
    check(message);
    await press(toggle);
    check(message);
  };
  await press(trigger);
  await press(choice(/^Cancel$/u));
  assert.equal(document.querySelector('[role="dialog"]') === null, true);
  check(/^$/u);
  await press(trigger);
  await press(choice(/^Add \d+ workers?$/u));
  await reopen(/^Starting a worker for .+\.$/u);
  await act(async () => vi.advanceTimersByTimeAsync(600));
  await reopen(/^$/u);
  assert.deepEqual([...document.querySelectorAll('[data-slot="toast-title"]')].map(title => title.textContent), ["Worker control was refused"]);
});
