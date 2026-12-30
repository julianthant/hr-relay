// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, it } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { buttonsIn, createRunJourneyWorld } from "../../support/helpers/dashboard/run-journey-world.js";

const world = createRunJourneyWorld();
afterEach(world.cleanup, 60_000);

function sessionsAnnouncements() {
  return document.querySelector('main section[aria-label="Session Panel"] [aria-live="polite"]');
}

function quitButton() {
  return buttonsIn(document).find(button => button.textContent === "Quit");
}

it("revokes Quit approval and cancels pending save reads across workspace replacement, retry and dismissal", async () => {
  const relay = await world.open();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const checks: { signal: AbortSignal | null | undefined; release: () => void }[] = [];
  let commands = 0;
  const replace = async () => {
    const client = createDashboardClient({ baseUrl: relay.origin, fetchImpl: async (url, init) => {
      const request = new URL(url);
      const headers = new Headers(init?.headers);
      headers.set("origin", relay.origin);
      if (request.pathname === "/api/v1/commands" && init?.method === "POST") commands++;
      const response = await fetch(url, { ...init, headers });
      if (request.pathname !== "/api/v1/application-lifecycle" || request.search !== "?quit=1") return response;
      const body = await response.text();
      const gate = Promise.withResolvers<void>();
      checks.push({ signal: init?.signal, release: gate.resolve });
      await gate.promise;
      return new Response(body, { status: response.status, headers: response.headers });
    } });
    await act(async () => root.render(createElement(DashboardClientProvider, { client, children: createElement(DashboardApp) })));
    await relay.waitFor(() => document.querySelector('button[aria-label="Search"]'), "the replacement workspace");
    assert.equal(document.querySelector('[role="dialog"]') === null, true);
  };
  const requestQuit = async () => {
    const index = checks.length;
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "q", metaKey: true, cancelable: true })));
    const check = await relay.waitFor(() => checks[index], "the save check response");
    assert.equal(check.signal?.aborted, false);
    assert.equal(quitButton()?.disabled, true);
    return check;
  };
  const approve = async () => {
    const check = await requestQuit();
    await act(async () => check.release());
    return relay.waitFor(() => {
      const button = quitButton();
      return button?.disabled === false ? button : undefined;
    }, "Quit approval");
  };
  try {
    await replace();
    const previous = await approve();
    await replace();
    assert.equal(previous.isConnected, false);
    await act(async () => previous.click());
    const pending = await requestQuit();
    await replace();
    assert.equal(pending.signal?.aborted, true);
    const current = await requestQuit();
    await act(async () => pending.release());
    assert.equal(quitButton()?.disabled, true);
    await act(async () => quitButton()?.click());
    const retry = await requestQuit();
    assert.equal(current.signal?.aborted, true);
    const announcements = sessionsAnnouncements();
    const main = announcements?.closest("main");
    assert.ok(announcements && main);
    assert.equal(main.getAttribute("aria-hidden"), "true");
    assert.ok(document.querySelector('[role="dialog"]')?.closest('[aria-hidden="true"], [inert]') === null);
    await relay.press(() => document.querySelector('[role="dialog"]'), /^Keep working$/);
    assert.equal(retry.signal?.aborted, true);
    await act(async () => {
      current.release();
      retry.release();
    });
    assert.equal(document.querySelector('[role="dialog"]') === null, true);
    assert.equal(main.hasAttribute("aria-hidden"), false);
    assert.ok(sessionsAnnouncements() === announcements);
    await approve();
    assert.equal(commands, 0);
    assert.deepEqual(relay.stored.runs(), []);
    assert.equal(relay.stored.writeIntents(), 0);
    assert.deepEqual(relay.stored.writes(), []);
  } finally {
    await act(async () => root.unmount());
    for (const check of checks) check.release();
    host.remove();
  }
}, 180_000);
