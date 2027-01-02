// @vitest-environment jsdom
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { act, createElement, useState } from "react";
import { afterEach, it, vi } from "vitest";
import { PRODUCT_WORKFLOW_COMPOSITION } from "../../../src/dashboard/app/workflow-sources.js";
import { applyNotificationReads } from "../../../src/dashboard/surfaces/notifications/notifications-view-model.js";
import type { InboxWiring } from "../../../src/dashboard/state/inbox-wiring-adapter.js";
import { DASHBOARD_MAIN_REGION_ID } from "../../../src/dashboard/surfaces/settings/settings-model.js";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { SETTINGS_SCHEMA_HASH, deriveSettingsPatchFingerprint, type SettingsPatch } from "../../../src/models/config/settings.js";
import { systemClock } from "../../../src/rules/time/clock.js";
import { resolveSampleRun, sampleInbox } from "../../support/fixtures/dashboard/notifications-preview.js";
import { notificationsSample } from "../../support/fixtures/dashboard/notifications-sample.js";
import { notificationJourney, sampleRunNotice } from "../../support/fixtures/dashboard/notification-journey.js";
import { typeDateKeys } from "../../support/helpers/dashboard/date-keys.js";
import { createDashboardAppMount } from "../../support/helpers/dashboard/dashboard-app-mount.js";
import { createRunJourneyWorld } from "../../support/helpers/dashboard/run-journey-world.js";

const world = createRunJourneyWorld();
const screen = createDashboardAppMount();
const panel = () => document.querySelector('[role="dialog"][aria-label="Notifications"]');
const selected = () => new URLSearchParams(window.location.search).get("run");

afterEach(async () => {
  vi.restoreAllMocks();
  await screen.dispose();
  await world.cleanup();
  window.history.replaceState(null, "", "/");
}, 60_000);

type FetchImpl = NonNullable<Parameters<typeof createDashboardClient>[0]["fetchImpl"]>;

function busyReadResponse() {
  return Response.json({ state: "error", code: "DASHBOARD_READ_FAILED", message: "Synthetic notification read refusal", retryable: true }, { status: 503 });
}

function controlledReads(origin: string) {
  type Hold = { path: string; reply: "busy" | undefined; release: PromiseWithResolvers<void>; decoded: PromiseWithResolvers<void>; request?: RequestInit };
  let next: Hold | undefined;
  const paths: string[] = [];
  let commands = 0;
  const fetchImpl: FetchImpl = async (url, init) => {
    const { pathname, search } = new URL(url);
    const path = pathname + search;
    paths.push(path);
    if (pathname === "/api/v1/commands") commands++;
    const hold = next?.path === path ? next : undefined;
    if (hold !== undefined) next = undefined;
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    const response = hold?.reply === "busy" ? busyReadResponse() : await fetch(url, { ...init, headers });
    if (hold === undefined) return response;
    const body = await response.text();
    const delayed = new Response(body, { status: response.status, headers: response.headers });
    hold.request = { ...init };
    const json = delayed.json.bind(delayed);
    vi.spyOn(delayed, "json").mockImplementation(async () => {
      try {
        const value: unknown = await json();
        return value;
      } finally { hold.decoded.resolve(); }
    });
    await hold.release.promise;
    return delayed;
  };
  return {
    client: createDashboardClient({ baseUrl: origin, fetchImpl }),
    hold(path: string, reply?: "busy") {
      const held: Hold = { path, reply, release: Promise.withResolvers<void>(), decoded: Promise.withResolvers<void>() };
      next = held;
      return held;
    },
    count: (path: string) => paths.filter(candidate => candidate === path).length,
    commands: () => commands,
  };
}

it("cancels closed or superseded notification reads and resumes a visible run only once", async () => {
  const { prepare, notificationId, runId, day } = notificationJourney();
  const relay = await world.open(undefined, undefined, prepare);
  const reads = controlledReads(relay.origin);
  assert.equal((await relay.client.readProfileSession()).state, "active");
  const { header } = await relay.client.runDetail(runId);
  const bell = () => relay.press(() => document, /^Notifications,/u);
  const notice = () => relay.press(panel, /Run failed/u);
  const target = `/api/v1/notifications/${notificationId}/target`;
  const historical = `/api/v1/dashboard?day=${day}`;
  const detail = `/api/v1/runs/${runId}`;
  const unread = () => {
    assert.equal(relay.stored.notificationStatus(notificationId), "unread");
    assert.equal(selected(), null);
    assert.equal(reads.commands(), 0);
  };
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const show = (value: DocumentVisibilityState) => act(async () => {
    visibility.mockReturnValue(value);
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await screen.mountSurface(reads.client, createElement(DashboardApp));
  await bell();
  const closed = reads.hold(target);
  await notice();
  const closedRequest = await relay.waitFor(() => closed.request, "the real target response");
  assert.equal(reads.count(target), 1);
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  assert.equal(panel() === null, true);
  assert.equal(closedRequest.signal?.aborted, true);
  await act(async () => {
    closed.release.resolve();
    await closed.decoded.promise;
  });
  assert.equal(reads.count(historical), 0);
  unread();

  await bell();
  const page = reads.hold(historical);
  await notice();
  await relay.waitFor(() => page.request, "the historical day response");
  await show("hidden");
  await act(async () => {
    page.release.resolve();
    await page.decoded.promise;
  });
  assert.equal(reads.count(detail), 0);
  unread();

  const earlier = reads.hold(detail);
  await show("visible");
  const earlierRequest = await relay.waitFor(() => earlier.request, "the resumed real run detail");
  const view = encodeURIComponent(JSON.stringify({ workflow: "separations" }));
  await act(async () => {
    const state: unknown = window.history.state;
    window.history.replaceState(state, "", `/?day=${systemClock.todayLocal()}&view=${view}`);
    window.dispatchEvent(new PopStateEvent("popstate", { state }));
  });
  assert.equal(earlierRequest.signal?.aborted, true);
  await act(async () => {
    earlier.release.resolve();
    await earlier.decoded.promise;
  });
  assert.equal(reads.count(detail), 1);
  unread();

  if (!panel()) await bell();
  await show("hidden");
  await notice();
  assert.equal(reads.count(target), 2);
  const denied = reads.hold(target, "busy");
  await show("visible");
  const refusal = () => [...panel()?.querySelectorAll('[role="status"]') ?? []].find(status => status.textContent === "Could not open this run");
  const deniedSignal = await relay.waitFor(() => denied.request?.signal, "the issued target before refusal");
  await show("hidden");
  await act(async () => {
    denied.release.resolve();
    await denied.decoded.promise;
  });
  assert.equal(refusal() === undefined, true);
  assert.equal(deniedSignal.aborted, false);
  unread();
  await show("visible");
  await relay.waitFor(refusal, "the visible target refusal");
  assert.equal(deniedSignal.aborted, true);
  assert.equal(reads.count(target), 3);
  assert.equal(reads.count(historical), 1);
  unread();

  const deniedDetail = reads.hold(detail, "busy");
  await notice();
  const detailSignal = await relay.waitFor(() => deniedDetail.request?.signal, "the detail request before refusal");
  await show("hidden");
  await act(async () => {
    deniedDetail.release.resolve();
    await deniedDetail.decoded.promise;
  });
  assert.equal(refusal() === undefined, true);
  assert.equal(detailSignal.aborted, false);
  unread();
  await show("visible");
  await relay.waitFor(refusal, "the visible detail refusal");
  assert.equal(detailSignal.aborted, true);
  assert.equal(reads.count(historical), 2);
  assert.equal(reads.count(detail), 2);
  unread();

  const pauseBusyDay = async () => {
    const beforeDay = reads.count(historical), beforeDetail = reads.count(detail);
    const busy = reads.hold(historical, "busy");
    await notice();
    const issued = await relay.waitFor(() => busy.request?.signal, "the busy historical day request");
    assert.ok(issued);
    await show("hidden");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => {
        busy.release.resolve();
        await busy.decoded.promise;
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      assert.equal(reads.count(historical), beforeDay + 1);
      assert.equal(reads.count(detail), beforeDetail);
      unread();
    } finally { vi.useRealTimers(); }
    return issued;
  };

  const cancelledRetry = await pauseBusyDay();
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  assert.equal(cancelledRetry.aborted, true);
  assert.equal(panel() === null, true);
  await show("visible");
  assert.equal(reads.count(historical), 3);
  unread();

  await bell();
  const resumedRetry = await pauseBusyDay();
  assert.equal(resumedRetry.aborted, false);
  await show("visible");
  await relay.waitFor(() => selected() === runId || undefined, "the verified run route after retry");
  await relay.waitFor(() => {
    const logs = document.querySelector('[aria-label="Selected run logs"]');
    return logs?.querySelector('[aria-label="Run logs"]') && logs.textContent?.includes(header.title) ? logs : undefined;
  }, "the selected run in visible Logs");
  assert.equal(new URLSearchParams(window.location.search).get("day"), day);
  assert.equal(panel() === null, true);
  await relay.waitFor(() => relay.stored.notificationStatus(notificationId) === "read" || undefined, "the one acknowledged notice");
  assert.equal(reads.count(target), 6);
  assert.equal(reads.count(historical), 5);
  assert.equal(reads.commands(), 1);
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
}, 180_000);

function holdFrames() {
  const schedule = window.requestAnimationFrame.bind(window), cancel = window.cancelAnimationFrame.bind(window);
  const pending = new Map<number, FrameRequestCallback>();
  let holding = true, lastHandle = 0;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => {
    if (!holding) return schedule(callback);
    pending.set(--lastHandle, callback);
    return lastHandle;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(handle => {
    if (!pending.delete(handle)) cancel(handle);
  });
  const drain = () => {
    for (const [handle, callback] of pending) {
      pending.delete(handle);
      callback(performance.now());
    }
  };
  return {
    passNewFrames() { holding = false; },
    drain,
    deliver: () => act(async () => { drain(); }),
  };
}

async function openRunWithHeldFrames(watchClose?: (frames: ReturnType<typeof holdFrames>) => () => Element | null | undefined) {
  const { prepare, notificationId, runId, day } = notificationJourney();
  const relay = await world.open(undefined, undefined, prepare);
  const reads = controlledReads(relay.origin);
  assert.equal((await relay.client.readProfileSession()).state, "active");
  const { header } = await relay.client.runDetail(runId);
  const detail = reads.hold(`/api/v1/runs/${runId}`);
  await screen.mountSurface(reads.client, createElement(DashboardApp));
  await relay.press(() => document, /^Notifications,/u);
  await relay.press(panel, /Run failed/u);
  await relay.waitFor(() => detail.request, "the verified run detail response");
  const frames = holdFrames();
  const closed = watchClose?.(frames);
  await act(async () => {
    detail.release.resolve();
    await detail.decoded.promise;
  });
  await relay.waitFor(() => selected() === runId || undefined, "the opened run route");
  if (closed === undefined) await relay.waitFor(() => document.activeElement?.closest('button[aria-label^="Notifications,"]'), "the closed panel's focus return to its bell");
  else await relay.waitFor(closed, "the panel's close event after the focus frame");
  frames.passNewFrames();
  await relay.waitFor(() => document.querySelector('[aria-label="Selected run logs"] [aria-label="Run logs"]')
    ?.closest('[aria-label="Selected run logs"]')?.textContent?.includes(header.title) || undefined, "the opened run's Logs");
  await relay.waitFor(() => relay.stored.notificationStatus(notificationId) === "read" || undefined, "the acknowledged notice");
  assert.equal(new URLSearchParams(window.location.search).get("day"), day);
  assert.equal(panel() === null, true);
  const main = document.getElementById(DASHBOARD_MAIN_REGION_ID);
  assert.ok(main);
  const acknowledgedOnce = () => {
    assert.equal(relay.stored.notificationStatus(notificationId), "read");
    assert.equal(reads.commands(), 1);
    assert.equal(relay.stored.writeIntents(), 0);
    assert.deepEqual(relay.stored.writeAttempts(), []);
  };
  return { relay, frames, main, acknowledgedOnce };
}

it("moves focus from the bell to the main region when an opened run's focus frame is uncontested", async () => {
  const { relay, frames, main, acknowledgedOnce } = await openRunWithHeldFrames();
  await frames.deliver();
  await relay.waitFor(() => document.activeElement === main || undefined, "focus on the active main region");
  acknowledgedOnce();
}, 120_000);

it("keeps focus on the main region when an opened run's focus frame arrives before the panel's close event", async () => {
  const focus: { beforeFrame?: Element | null; afterFrame?: Element | null; afterClose?: Element | null } = {};
  const { main, acknowledgedOnce } = await openRunWithHeldFrames(frames => {
    const dialog = panel();
    assert.ok(dialog);
    dialog.addEventListener("focusScope.autoFocusOnUnmount", () => {
      focus.beforeFrame = document.activeElement;
      frames.passNewFrames();
      frames.drain();
      focus.afterFrame = document.activeElement;
      queueMicrotask(() => { focus.afterClose = document.activeElement; });
    }, { capture: true, once: true });
    return () => focus.afterClose;
  });
  assert.equal(focus.beforeFrame === main, false);
  assert.equal(focus.afterFrame === main, true);
  assert.equal(focus.afterClose === main, true);
  assert.equal(document.activeElement === main, true);
  acknowledgedOnce();
}, 120_000);

it("keeps a newer keyboard focus when an opened run's focus frame arrives late", async () => {
  const { frames, acknowledgedOnce } = await openRunWithHeldFrames();
  const search = document.querySelector<HTMLButtonElement>('button[aria-label="Search"]');
  assert.ok(search);
  await act(async () => {
    document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    search.focus();
  });
  assert.equal(document.activeElement === search, true);
  await frames.deliver();
  assert.equal(document.activeElement === search, true);
  acknowledgedOnce();
}, 120_000);

it("leaves a replacement dashboard's focus alone when the retired dashboard's focus frame arrives late", async () => {
  const { relay, frames, main: retired, acknowledgedOnce } = await openRunWithHeldFrames();
  await screen.dispose();
  const replacement = controlledReads(relay.origin);
  await screen.mountSurface(replacement.client, createElement(DashboardApp));
  await relay.waitFor(() => document.querySelector('button[aria-label^="Notifications,"]'), "the replacement dashboard's served notices");
  const main = await relay.waitFor(() => document.getElementById(DASHBOARD_MAIN_REGION_ID), "the replacement main region");
  assert.equal(main === retired, false);
  const focused = document.activeElement;
  assert.equal(focused === main, false);
  await frames.deliver();
  assert.equal(document.activeElement === focused, true);
  assert.equal(replacement.commands(), 0);
  acknowledgedOnce();
}, 120_000);

function runNoticeComposition(base: ReturnType<typeof sampleRunNotice>) {
  function useRunInbox() {
    const [marks, setMarks] = useState<Readonly<Record<string, boolean>>>({});
    return sampleInbox(applyNotificationReads(base, marks), base, setMarks);
  }
  return () => ({
    ...PRODUCT_WORKFLOW_COMPOSITION, harness: { useInbox: useRunInbox, resolveRun: resolveSampleRun },
  });
}

it("keeps the sample failure destination behind the notification click's visibility and cancellation", async () => {
  const { prepare, runId, day, notificationId } = notificationJourney();
  const relay = await world.open(undefined, undefined, prepare);
  const reads = controlledReads(relay.origin);
  const composition = runNoticeComposition(sampleRunNotice(runId, day, "failure"));
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const show = (value: DocumentVisibilityState) => act(async () => {
    visibility.mockReturnValue(value);
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const historical = `/api/v1/dashboard?day=${day}`;
  const detail = `/api/v1/runs/${runId}`;
  await screen.mountSurface(reads.client, createElement(DashboardApp, { workflowComposition: composition }));
  await relay.press(() => document, /^Notifications, 1 unread$/u);
  await show("hidden");
  const held = reads.hold(historical);
  await relay.press(panel, /Run failed/u);
  assert.equal(reads.count(historical), 0);

  await show("visible");
  const request = await relay.waitFor(() => held.request, "the sample failure's served historical day");
  assert.ok(request.signal);
  await show("hidden");
  await act(async () => {
    held.release.resolve();
    await held.decoded.promise;
  });
  assert.equal(reads.count(detail), 0);
  assert.ok(panel()?.querySelector('[data-unread="true"]'));

  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  assert.equal(request.signal.aborted, true);
  assert.equal(panel() === null, true);
  await show("visible");
  assert.equal(reads.count(historical), 1);
  assert.equal(reads.count(detail), 0);
  assert.equal(selected(), null);
  assert.equal(reads.commands(), 0);
  assert.equal(relay.stored.notificationStatus(notificationId), "unread");
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
}, 120_000);

function useSampleSettingsNotice(): InboxWiring {
  const [reads, setReads] = useState<Readonly<Record<string, boolean>>>({});
  const sample = notificationsSample("centre");
  assert(sample.state === "ready");
  const base = { ...sample, items: sample.items.filter(item => item.kind === "chatgpt" && !item.read), pinned: [] };
  return sampleInbox(applyNotificationReads(base, reads), base, setReads);
}

const sampleComposition = () => ({
  ...PRODUCT_WORKFLOW_COMPOSITION, harness: { useInbox: useSampleSettingsNotice },
});

async function seedJobEndDate(client: DashboardClient) {
  assert.equal((await client.readProfileSession()).state, "active");
  const { currentFiscalYear, revision } = await client.editableSettings();
  const path = `annualDates.FY${String(currentFiscalYear)}.jobEndDate`;
  const date = `06/29/${String(currentFiscalYear)}`;
  const patch: SettingsPatch = { [path]: { set: date } };
  const outcome = await client.applySettings({
    commandId: randomUUID(), family: "settings", type: "apply-settings", source: "dashboard",
    requestedBy: "local-operator", requestedAt: systemClock.now().toISOString(), target: { expectedRevision: revision },
    payload: { settingsSchemaHash: SETTINGS_SCHEMA_HASH, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch },
  });
  assert.equal(outcome.state, "applied");
  return { path, date, unfinished: `06/dd/${String(currentFiscalYear)}` };
}

async function dirtySettings(journey?: ReturnType<typeof notificationJourney>) {
  const relay = await world.open(undefined, undefined, journey?.prepare);
  const { path, date, unfinished } = await seedJobEndDate(relay.client);
  const reads = controlledReads(relay.origin);
  window.history.replaceState(null, "", `/?day=${journey?.day ?? systemClock.todayLocal()}&settings=general`);
  const workflowComposition = journey === undefined ? sampleComposition : runNoticeComposition(sampleRunNotice(journey.runId, journey.day, "run"));
  await screen.mountSurface(reads.client, createElement(DashboardApp, { workflowComposition }));
  const part = (key: string) => document.querySelector<HTMLElement>(`[data-settings-path="${path}"] [role="spinbutton"][data-type="${key}"]`);
  const shown = () => ["month", "day", "year"].map(key => part(key)?.textContent).join("/");
  await relay.waitFor(() => shown() === date || undefined, "the saved Settings date segments");
  await typeDateKeys(part("day") ?? assert.fail("Missing Settings day segment"), ["Backspace", "Backspace"], false);
  assert.equal(shown(), unfinished);
  vi.spyOn(document, "hasFocus").mockReturnValue(false);

  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const show = (value: DocumentVisibilityState) => act(async () => {
    visibility.mockReturnValue(value);
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const confirm = () => [...document.querySelectorAll("button")].find(button => button.textContent === "Discard changes")?.closest('[role="dialog"]') ?? null;
  const discard = () => relay.press(confirm, /^Discard changes$/u);
  await relay.press(() => document, /^Notifications, 1 unread$/u);
  return { relay, reads, show, confirm, discard, shown, date, unfinished };
}

it("keeps a local run notice unread and preserves dirty Settings on hidden discard", async () => {
  const journey = notificationJourney();
  const { relay, reads, show, confirm, discard, shown, unfinished } = await dirtySettings(journey);
  const openSample = () => relay.press(panel, /Run failed/u);
  await openSample();
  await relay.waitFor(confirm, "the run's discard confirmation");
  await show("hidden");
  await discard();
  assert.equal(selected(), null);
  assert.equal(shown(), unfinished);
  assert.ok(panel()?.querySelector('[data-unread="true"]'));
  await show("visible");
  assert.equal(selected(), null);
  assert.equal(shown(), unfinished);
  await openSample();
  await relay.waitFor(confirm, "the fresh run discard confirmation");
  await discard();
  await relay.waitFor(() => selected() === journey.runId || undefined, "the visible sample run");
  assert.ok(document.querySelector('button[aria-label="Notifications, 0 unread"]'));
  assert.equal(reads.commands(), 0);
  assert.equal(relay.stored.notificationStatus(journey.notificationId), "unread");
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
}, 180_000);

it("keeps the dirty Settings draft and sample notice unread when discard is confirmed while hidden", async () => {
  const { relay, reads, show, confirm, discard, shown, date, unfinished } = await dirtySettings();
  const openSample = () => relay.press(panel, /ChatGPT usage limit reached/u);
  const settingsTarget = () => new URLSearchParams(window.location.search).get("settingsTarget");
  await openSample();
  await relay.waitFor(confirm, "the dirty Settings confirmation");
  assert.equal(shown(), unfinished);
  await show("hidden");
  await discard();
  assert.equal(settingsTarget(), null);
  assert.equal(shown(), unfinished);
  assert.ok(panel()?.querySelector('[data-unread="true"]'));
  assert.equal(reads.commands(), 0);

  await show("visible");
  await openSample();
  await relay.waitFor(confirm, "the fresh visible discard confirmation");
  assert.equal(shown(), unfinished);
  await discard();
  await relay.waitFor(() => settingsTarget() === "chatgpt.account" || undefined, "the opened ChatGPT Settings destination");
  assert.equal(shown(), date);
  assert.ok(document.querySelector('button[aria-label="Notifications, 0 unread"]'));
  assert.equal(reads.commands(), 0);
  assert.equal(relay.stored.writeIntents(), 0);
}, 180_000);
