// @vitest-environment jsdom
import assert from "node:assert/strict";
import { Hono } from "hono";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { RuntimeLifetimeLock } from "../../../../../src/backend/storage/admission/lifetime-lock.js";
import type { DashboardApp } from "../../../../../src/backend/transports/http/routes/api-types.js";
import { registerChatGptAccountRoutes } from "../../../../../src/backend/transports/http/routes/chatgpt-account.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { createServedChatGptAccountPort } from "../../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js";
import { ChatGptAccountSettings } from "../../../../../src/dashboard/surfaces/settings/general/chatgpt-account.js";
import { createServedPreflightOcrPort } from "../../../../../src/dashboard/surfaces/settings/preflight/preflight-ocr-model.js";
import { runtimeProfiles } from "../../../../../src/models/config/define-runtime-isolation.js";
import { chatGptFixture } from "../../../../support/helpers/chatgpt-account-fixtures.js";
import { scaledMs } from "../../../../support/time-scale.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const ORIGIN = "http://127.0.0.1";
let root: Root | undefined;
beforeEach(() => { vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }); });
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const nameOf = (node: Element) => node.getAttribute("aria-label") ?? node.textContent ?? "";
const row = () => document.querySelector('[data-settings-path="chatgpt.account"]');
const question = () => document.querySelector('[role="dialog"]');
const actions = () => [...row()?.querySelectorAll("a, button") ?? []].map(nameOf);
const settle = (check: () => void) => vi.waitFor(async () => {
  await act(async () => { await new Promise(resolve => { setTimeout(resolve, 0); }); });
  check();
}, { timeout: scaledMs(10_000) });

async function press(region: Element | null, name: string): Promise<void> {
  const button = [...region?.querySelectorAll("button") ?? []].find(node => nameOf(node) === name);
  assert.ok(button, `button ${name}`);
  await act(async () => {
    button.focus();
    button.click();
  });
}

async function refusedRenewal(opens: () => boolean = () => true) {
  const f = await chatGptFixture();
  await f.connected();
  f.clock.advanceWall(3_600_000);
  const lifetime = f.admission.lifetime;
  assert.ok(lifetime instanceof RuntimeLifetimeLock);
  const lockPort = vi.spyOn(lifetime, "port", "get").mockReturnValue(runtimeProfiles.development.lockPort);
  const app: DashboardApp = new Hono();
  registerChatGptAccountRoutes(app, { clock: f.clock, chatGptAccount: f.service });
  const client = createDashboardClient({ baseUrl: ORIGIN, fetchImpl: async (url, init) => app.request(url, {
    ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), host: "127.0.0.1", origin: ORIGIN, "content-type": "application/json" },
  }) });
  const opened: string[] = [];
  const port = createServedChatGptAccountPort(client, { nowMs: () => f.clock.nowMs(),
    open: () => opens() ? { navigate: url => { opened.push(url); }, close() {} } : undefined });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(createElement(ChatGptAccountSettings, { port })));
  const close = async () => {
    port.dispose();
    lockPort.mockRestore();
    await f.cleanup();
  };
  return { f, opened, close };
}

it("reconnects a session this copy cannot renew only after the operator confirms, through a fresh sign-in", async () => {
  const { f, opened, close } = await refusedRenewal();
  try {
    await settle(() => assert.deepEqual(actions(), ["Reconnect", "Disconnect"]));
    assert.equal(row()?.textContent, "ChatGPTSession expiredReconnect");
    const stored = f.repository.read(), sent = f.calls.length;

    await press(row(), "Reconnect");
    assert.match(question()?.textContent ?? "", /Reconnect ChatGPT\?.*disconnects the expired session/u);
    await press(question(), "Cancel");
    await settle(() => assert.equal(document.activeElement?.textContent, "Reconnect"));
    assert.equal(question() === null, true);
    assert.deepEqual(f.repository.read(), stored);
    assert.equal(f.calls.length, sent);
    assert.deepEqual(opened, []);

    await press(row(), "Reconnect");
    await press(question(), "Reconnect");
    await settle(() => assert.match(row()?.textContent ?? "", /Finish in your browser/u));
    assert.deepEqual(actions(), ["Reopen sign-in page", "Cancel"]);
    await settle(() => assert.equal(document.activeElement?.getAttribute("aria-label"), "Reopen sign-in page"));
    assert.equal(f.repository.read()?.session, null);
    assert.equal(f.calls.filter(call => call.url.endsWith("/revoke")).length, 1);
    assert.equal(opened.length, 1);

    await f.callback({ authorizationUrl: opened[0] });
    await settle(() => assert.match(row()?.textContent ?? "", /synthetic@example\.com/u));
    assert.deepEqual(actions(), ["Manage usage", "Disconnect"]);
    const grants = f.calls.flatMap(call => call.init.body instanceof URLSearchParams ? call.init.body.getAll("grant_type") : []);
    assert.deepEqual(grants, ["authorization_code", "authorization_code"]);
  } finally { await close(); }
});

it("keeps the stored session and offers Reconnect again when the sign-in window does not open", async () => {
  const { f, close } = await refusedRenewal(() => false);
  try {
    await settle(() => assert.deepEqual(actions(), ["Reconnect", "Disconnect"]));
    const stored = f.repository.read(), sent = f.calls.length;
    await press(row(), "Reconnect");
    await press(question(), "Reconnect");
    await settle(() => assert.deepEqual(actions(), ["Retry"]));
    assert.deepEqual(f.repository.read(), stored);
    await press(row(), "Retry");
    await settle(() => assert.deepEqual(actions(), ["Reconnect", "Disconnect"]));
    assert.deepEqual(f.repository.read(), stored);
    assert.equal(f.calls.length, sent);
  } finally { await close(); }
});

async function expiryScreen() {
  const f = await chatGptFixture();
  await f.connected();
  assert.ok(f.admission.lifetime instanceof RuntimeLifetimeLock);
  const lockPort = vi.spyOn(f.admission.lifetime, "port", "get").mockReturnValue(runtimeProfiles.development.lockPort);
  const app: DashboardApp = new Hono(), requests: string[] = [];
  registerChatGptAccountRoutes(app, { clock: f.clock, chatGptAccount: f.service });
  const client = createDashboardClient({ baseUrl: ORIGIN, fetchImpl: async (url, init) => {
    requests.push(new URL(String(url)).pathname.split("/").at(-1) ?? "");
    return app.request(url, { ...init, headers: { host: "127.0.0.1", origin: ORIGIN, "content-type": "application/json" } });
  } });
  vi.useFakeTimers();
  const port = createServedChatGptAccountPort(client, { nowMs: () => f.clock.nowMs(), open: () => assert.fail("Unexpected sign-in") });
  const ocr = createServedPreflightOcrPort(client, port);
  const ready = port.refresh();
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const render = (open: boolean) => act(async () => root?.render(open ? createElement(ChatGptAccountSettings, { port }) : null));
  return { f, port, ocr, ready, render, requests, close: async () => {
    await render(false);
    ocr.dispose();
    port.dispose();
    lockPort.mockRestore();
    await f.cleanup();
  } };
}

it.each(["closed General", "hidden tab"] as const)("defers an expired account check with %s until General is visible again", async away => {
  const screen = await expiryScreen();
  const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  try {
    await screen.render(true);
    await act(async () => { await screen.ready; });
    assert.deepEqual(actions(), ["Manage usage", "Disconnect"]);
    assert.deepEqual(screen.requests, ["chatgpt-account", "check"]);
    const calls = screen.f.calls.length;
    if (away === "closed General") await screen.render(false);
    else {
      visible.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    }
    await act(async () => {
      screen.f.clock.advanceWall(3_600_000);
      await vi.advanceTimersByTimeAsync(3_600_000);
    });
    assert.deepEqual(screen.port.getSnapshot(), { state: "expired" });
    assert.equal(screen.ocr.getSnapshot().state, "disabled");
    assert.deepEqual(screen.requests, ["chatgpt-account", "check"]);
    assert.equal(screen.f.calls.length, calls);

    vi.useRealTimers();
    if (away === "closed General") await screen.render(true);
    else {
      visible.mockReturnValue("visible");
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    }
    await settle(() => assert.deepEqual(actions(), ["Reconnect", "Disconnect"]));
    assert.match(row()?.textContent ?? "", /Session expired/u);
    assert.deepEqual(screen.requests, ["chatgpt-account", "check", "chatgpt-account", "check"]);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    assert.deepEqual(screen.requests, ["chatgpt-account", "check", "chatgpt-account", "check"]);
    assert.equal(screen.f.calls.length, calls);
  } finally {
    visible.mockRestore();
    vi.useRealTimers();
    await screen.close();
  }
});
