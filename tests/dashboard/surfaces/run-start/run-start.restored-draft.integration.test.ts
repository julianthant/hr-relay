// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, it, onTestFinished, vi } from "vitest";
import { DashboardApp } from "../../../../src/dashboard/app/dashboard-app.js";
import { parseRoute, routeToSearch } from "../../../../src/dashboard/app/navigation/url-state.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { BOUNDED_READ_BUDGET_MS } from "../../../../src/dashboard/client/read-deadline.js";
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";
import { PreflightReadinessWireSchema } from "../../../../src/models/preflight/preflight-contract.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { createDashboardAppMount } from "../../../support/helpers/dashboard/dashboard-app-mount.js";
import { loadLazyPages } from "../../../support/helpers/dashboard/lazy-pages.js";
import { buttonsIn, createRunJourneyWorld } from "../../../support/helpers/dashboard/run-journey-world.js";
import { EXECUTOR_EID } from "../../../support/helpers/executor-sessions.js";

const world = createRunJourneyWorld();
const screen = createDashboardAppMount();
afterEach(async () => {
  await screen.dispose();
  await world.cleanup();
}, 60_000);

const dialog = () => document.querySelector(".launch-dialog");
const effectiveDate = () => dialog()?.querySelector<HTMLInputElement>('input[aria-label="Effective date"]');
const typed = () => dialog()?.querySelector<HTMLTextAreaElement>("textarea");
const activeStage = () => dialog()?.querySelector('[aria-current="step"] button')?.getAttribute("aria-label");

async function back() {
  await act(async () => {
    const arrived = new Promise<void>(resolve => window.addEventListener("popstate", () => resolve(), { once: true }));
    window.history.back();
    await arrived;
  });
}

async function enterEmployee() {
  const input = typed();
  assert.ok(input);
  const descriptor: { set?: (this: HTMLTextAreaElement, value: string) => void } | undefined = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
  const setValue = descriptor?.set;
  assert.ok(setValue);
  await act(async () => {
    setValue.call(input, "10812345");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("restores Start for a different workflow and only reports a draft after an edit", async () => {
  const relay = await world.open();
  const view = { workflow: "person-lookup", launchServed: "work-study", launchStage: "Input" } as const;
  window.history.replaceState(null, "", `/${routeToSearch({ start: true, view })}`);
  await screen.mountSurface(relay.client, createElement(DashboardApp));
  await loadLazyPages();
  const date = await relay.waitFor(effectiveDate, "the restored Work-Study effective date");
  assert.equal(parseRoute(window.location.search).view?.workflow, "person-lookup");
  const expectedDate = date.value;
  assert.match(expectedDate, /^\d{2}\/\d{2}\/\d{4}$/u);

  const reopen = async () => {
    await relay.press(dialog, /^Close$/u);
    await relay.waitFor(() => dialog() === null ? true : undefined, "the Start dialog to close");
    assert.equal(parseRoute(window.location.search).start, false);
    await back();
    const returnedDate = await relay.waitFor(effectiveDate, "the returned Work-Study effective date");
    assert.equal(parseRoute(window.location.search).view?.launchServed, "work-study");
    assert.equal(returnedDate.value, expectedDate);
  };
  await reopen();
  assert.equal(typed()?.value, "");
  assert.doesNotMatch(dialog()?.textContent ?? "", /Draft kept/u);

  await enterEmployee();
  await reopen();
  assert.equal(typed()?.value, "10812345");
  assert.match(dialog()?.textContent ?? "", /Draft kept/u);
  assert.deepEqual([relay.stored.startOutcomes(), relay.stored.runs(), relay.stored.writeAttempts()], [[], [], []]);
  assert.equal(relay.stored.writeIntents(), 0);
});

it("does not report a kept draft when Rerun opens for the same workflow", async () => {
  const relay = await world.open();
  relay.breakUcpath();
  const source = await relay.start("person-lookup", { mode: "search", emplId: EXECUTOR_EID, crmCheck: true, keepNonHdh: false, includeCrmDates: true });
  await relay.ends(source, "failed");
  const stored = () => [relay.stored.runs(), relay.stored.failures(), relay.stored.startOutcomes(), relay.stored.writeAttempts(), relay.stored.writeIntents()];
  const before = stored();
  window.history.replaceState(null, "", `/${routeToSearch({ start: false, day: systemClock.todayLocal(), run: source, view: { workflow: "person-lookup" } })}`);
  await screen.mountSurface(relay.client, createElement(DashboardApp));
  await loadLazyPages();

  const openStart = async () => {
    await relay.press(() => document.querySelector('[aria-label="Queue header"]'), /^Start run$/u);
    return relay.waitFor(typed, "the Person Lookup input");
  };
  const close = async () => {
    await relay.press(dialog, /^Close$/u);
    await relay.waitFor(() => dialog() === null ? true : undefined, "the Start dialog to close");
  };
  await openStart();
  assert.equal(parseRoute(window.location.search).view?.launchServed, "person-lookup");
  await enterEmployee();
  await close();
  const timers = vi.spyOn(window, "setTimeout");
  onTestFinished(() => timers.mockRestore());
  const noticeTimers = () => timers.mock.calls.filter(([, ms]) => ms === 6000).length;
  assert.equal((await openStart()).value, "10812345");
  assert.match(dialog()?.textContent ?? "", /Draft kept/u);
  assert.equal(noticeTimers(), 1);
  await close();

  await relay.press(() => document.querySelector(`[data-demo-row-id="${source}"]`), /^Rerun$/u);
  const rerun = await relay.waitFor(() => {
    const opened = document.querySelector(".launch-rerun");
    const ready = opened?.querySelector("#run-start-steps") && buttonsIn(opened).some(button => button.textContent === "Next" && !button.disabled);
    return ready ? opened : undefined;
  }, "the failed run's steps");
  assert.equal(parseRoute(window.location.search).view?.launchRerun?.runId, source);
  assert.doesNotMatch(rerun.textContent ?? "", /Draft kept/u);
  assert.equal(noticeTimers(), 1);
  assert.deepEqual(stored(), before);
}, 180_000);

it("shows Input for unavailable Steps without adding a history entry and keeps edits across Back", async () => {
  const relay = await world.open();
  const view = { workflow: "person-lookup", launchServed: "person-lookup", launchStage: "Steps", launchCustomize: false } as const;
  window.history.replaceState(null, "", `/${routeToSearch({ start: true, view })}`);
  await screen.mountSurface(relay.client, createElement(DashboardApp));
  await loadLazyPages();
  await relay.waitFor(typed, "the restored input");
  assert.equal(activeStage(), "1 Input");
  assert.ok(dialog()?.querySelector('button[aria-label="3 Steps"]') === null);
  assert.equal(parseRoute(window.location.search).view?.launchStage, "Steps");

  await enterEmployee();
  await relay.press(dialog, /^Next$/u);
  assert.equal(activeStage(), "2 Start");
  const customize = await relay.waitFor(() => [...dialog()?.querySelectorAll<HTMLInputElement>('[role="switch"]') ?? []]
    .find(node => node.closest("label")?.textContent === "Customize steps"), "Customize steps");
  await act(async () => { customize.click(); });
  assert.equal(activeStage(), "2 Start");
  assert.equal(dialog()?.querySelector<HTMLButtonElement>('button[aria-label="3 Steps"]')?.disabled, true);
  await relay.press(dialog, /^Next$/u);
  assert.equal(activeStage(), "3 Steps");
  await back();
  assert.equal(activeStage(), "2 Start");
  await back();
  assert.equal(activeStage(), "2 Start");
  assert.ok(dialog()?.querySelector('button[aria-label="3 Steps"]') === null);
  await back();
  assert.equal(activeStage(), "1 Input");
  assert.equal(typed()?.value, "10812345");
  assert.deepEqual([relay.stored.startOutcomes(), relay.stored.runs(), relay.stored.writeAttempts()], [[], [], []]);
  assert.equal(relay.stored.writeIntents(), 0);
});

it("cancels the selected workflow's check when Start closes before its answer and checks again on reopen", async () => {
  const relay = await world.open();
  const startWork = /^\/api\/v1\/(?:start-plans|rerun-warnings|commands|preflight\/rerun|intake|ocr|assistant\/(?:respond|turns)|settings\/chatgpt-account\/)/u;
  const checks: { selection: string; signal: AbortSignal | null | undefined; answered: PromiseWithResolvers<{ status: number; body: unknown }> }[] = [];
  const blocked: string[] = [];
  const reports: string[] = [];
  const release = Promise.withResolvers<void>();
  let startupAnswers = 0;
  const client = createDashboardClient({ baseUrl: relay.origin, surface: () => "queue", fetchImpl: async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const method = init?.method ?? "GET";
    if (method !== "GET" && startWork.test(pathname)) {
      blocked.push(`${method} ${pathname}`);
      throw new Error(`Blocked before dispatch: ${method} ${pathname}`);
    }
    if (pathname === "/api/v1/debug/errors" && typeof init?.body === "string") reports.push(init.body);
    const headers = new Headers(init?.headers);
    headers.set("origin", relay.origin);
    const send = () => fetch(url, { ...init, headers });
    if (pathname !== "/api/v1/preflight") return send();
    const selection = searchParams.get("selection");
    if (selection === null) {
      const startup = await send();
      startupAnswers += 1;
      return startup;
    }
    const check = { selection, signal: init?.signal, answered: Promise.withResolvers<{ status: number; body: unknown }>() };
    const held = checks.push(check) === 1;
    if (held) await release.promise;
    const reply = held
      ? Response.json({ state: "error", code: "PREFLIGHT_READ_UNAVAILABLE", message: "Synthetic busy check", retryable: true }, { status: 503 })
      : await send();
    const json = reply.json.bind(reply);
    reply.json = async () => {
      const body: unknown = await json();
      check.answered.resolve({ status: reply.status, body });
      return body;
    };
    return reply;
  } });
  const openStart = async () => {
    await relay.press(() => document.querySelector('[aria-label="Queue header"]'), /^Start run$/u);
    await relay.waitFor(effectiveDate, "the Work-Study effective date");
    assert.equal(parseRoute(window.location.search).view?.launchServed, "work-study");
    assert.equal(activeStage(), "1 Input");
  };
  try {
    window.history.replaceState(null, "", `/${routeToSearch({ start: false, view: { workflow: "work-study" } })}`);
    await screen.mountSurface(client, createElement(DashboardApp));
    await loadLazyPages();
    await relay.waitFor(() => document.querySelector('section[aria-label="Queue"]')?.textContent?.includes("No runs on this day") || undefined, "the loaded empty queue");
    await relay.waitFor(() => startupAnswers === 1 || undefined, "the startup attention answer");
    assert.equal(checks.length, 0);

    await openStart();
    const abandoned = await relay.waitFor(() => checks[0], "the selected workflow's check");
    assert.deepEqual(JSON.parse(abandoned.selection), { workflowId: "work-study" });
    assert.ok(abandoned.signal);
    assert.equal(abandoned.signal.aborted, false);
    assert.equal(checks.length, 1);
    await relay.press(dialog, /^Close$/u);
    await relay.waitFor(() => dialog() === null ? true : undefined, "the Start dialog to close");
    assert.equal(abandoned.signal.aborted, true, "closing Start cancels its pending check");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const late = await act(async () => {
      release.resolve();
      return abandoned.answered.promise;
    });
    assert.equal(late.status, 503);
    await act(async () => { await vi.advanceTimersByTimeAsync(BOUNDED_READ_BUDGET_MS); });
    vi.useRealTimers();
    assert.equal(checks.length, 1);

    await openStart();
    const fresh = await relay.waitFor(() => checks[1], "the reopened workflow's check");
    const answer = await act(async () => fresh.answered.promise);
    assert.deepEqual(JSON.parse(fresh.selection), { workflowId: "work-study" });
    assert.equal(answer.status, 200);
    const readiness = PreflightReadinessWireSchema.parse(answer.body);
    assert.ok(readiness.state === "unavailable");
    assert.equal(readiness.code, "PREFLIGHT_EVIDENCE_MISSING");
    assert.equal(fresh.signal?.aborted, false);
    assert.equal(checks.length, 2);
    assert.equal(startupAnswers, 1);
    const shown = document.body.textContent ?? "";
    for (const failure of ["Synthetic busy check", "Could not run checks", ERROR_CATALOG.PREFLIGHT_READ_FAILED.text, ERROR_CATALOG.PREFLIGHT_READ_UNAVAILABLE.text]) {
      assert.equal(shown.includes(failure), false, failure);
    }
    assert.deepEqual(reports.filter(report => /preflight/iu.test(report)), []);
    assert.deepEqual(blocked, []);
    assert.deepEqual([relay.stored.startOutcomes(), relay.stored.runs(), relay.stored.writeAttempts()], [[], [], []]);
    assert.equal(relay.stored.writeIntents(), 0);
  } finally {
    vi.useRealTimers();
    release.resolve();
  }
}, 180_000);
