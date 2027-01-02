// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, describe, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { STARTUP_READ_DEADLINE_MS } from "../../../src/dashboard/app/startup/first-screen.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { DUO_SECURITY_TARGET } from "../../../src/dashboard/surfaces/settings/preflight/preflight-remedy-model.js";
import { DashboardErrorReportSchema, type DashboardErrorReport } from "../../../src/models/events/debug-report.js";
import { createDashboardAppMount } from "../../support/helpers/dashboard/dashboard-app-mount.js";
import { loadLazyPages } from "../../support/helpers/dashboard/lazy-pages.js";
import { buttonsIn, createRunJourneyWorld } from "../../support/helpers/dashboard/run-journey-world.js";
import { active, dashboardServer, never, start } from "./startup/startup-harness.js";

const DUO_KEYS_PATH = "/api/v1/profile/account/duo-keys";
const DUO_KEYS_REPORT_ROUTES = ["/api/v1/profile", "client:readProfileDuoKeys"];
const SAVED_CHAT = "00000000-0000-4000-8000-0000000000c1";

it("reveals a cold Account page with its Duo keys unavailable when the read exceeds the startup deadline", async () => {
  const app = await start({
    "/api/v1/profile/state": () => Response.json(active),
    [DUO_KEYS_PATH]: never,
  }, dashboardServer(), "/?settings=account");
  try {
    await vi.waitFor(() => assert.ok(app.host.querySelector('[aria-label="Loading Duo security keys"]')), { timeout: 5_000 });
    assert.ok(app.paths.includes(DUO_KEYS_PATH), "the Duo key request reached the stalled endpoint");
    assert.deepEqual(app.frames, ["loading"]);
    await act(async () => { await new Promise(resolve => setTimeout(resolve, STARTUP_READ_DEADLINE_MS)); });
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), { timeout: 2_000, interval: 50 });
    assert.deepEqual(app.frames, ["loading", "dashboard"]);
    assert.match(app.firstDashboard(), /Duo keys unavailable/u);
  } finally { await app.stop(); }
}, STARTUP_READ_DEADLINE_MS + 25_000);

function keyListClient(origin: string) {
  const reads: Readonly<{ signal: AbortSignal | null | undefined }>[] = [];
  const blocked: string[] = [];
  const reports: DashboardErrorReport[] = [];
  const gate = Promise.withResolvers<void>();
  const unavailable = () => Response.json({ state: "error", code: "DUO_CREDENTIAL_UNAVAILABLE" }, { status: 503 });
  const answerList = async (url: string, init: RequestInit) => {
    const { signal } = init;
    const turn = reads.push({ signal });
    if (turn === 1) {
      signal?.addEventListener("abort", () => gate.resolve(), { once: true });
      await gate.promise;
      signal?.throwIfAborted();
      return unavailable();
    }
    return turn === 3 ? unavailable() : fetch(url, init);
  };
  const client = createDashboardClient({ baseUrl: origin, surface: () => "settings", fetchImpl: async (url, init) => {
    const { pathname, search } = new URL(url);
    const method = init?.method?.toUpperCase() ?? "GET";
    if (method === "POST" && pathname === "/api/v1/debug/errors") {
      assert.ok(typeof init?.body === "string");
      reports.push(DashboardErrorReportSchema.parse(JSON.parse(init.body)));
      return Response.json({ state: "recorded" });
    }
    if (method !== "GET" && method !== "HEAD") {
      blocked.push(`${method} ${pathname}`);
      return Response.json({ state: "error", code: "FIXTURE_UNAVAILABLE" }, { status: 503 });
    }
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    const request = { ...init, headers };
    return pathname === DUO_KEYS_PATH && search === "" ? answerList(url, request) : fetch(url, request);
  } });
  const diagnostics = () => reports.filter(({ route }) => DUO_KEYS_REPORT_ROUTES.includes(route)).map(({ code }) => code);
  return { client, reads, blocked, diagnostics, release: () => gate.resolve() };
}

const duoRow = () => document.querySelector<HTMLElement>(`[data-settings-path="${DUO_SECURITY_TARGET}"]`);
const duoRowShows = (text: string) => duoRow()?.textContent?.includes(text) === true;
const labelled = (label: string) => buttonsIn(document).find(button => button.getAttribute("aria-label") === label);
const accountLink = () => [...document.querySelectorAll<HTMLAnchorElement>('nav[aria-label="Settings sections"] a')]
  .find(link => link.textContent?.trim() === "Account");

describe("leaving Account during its Duo key list read", () => {
  const world = createRunJourneyWorld();
  const screen = createDashboardAppMount();

  afterEach(async () => {
    await screen.dispose();
    await world.cleanup();
  }, 60_000);

  it("cancels the pending Duo key list read when Settings closes and reads the list afresh on return", async () => {
    const relay = await world.open();
    const session = await relay.client.readProfileSession();
    assert.ok(session.state === "active");
    const scope = { profileId: session.profileId, epoch: session.epoch };
    const before = await relay.client.readProfileDuoKeys(scope);
    const key = before.keys[0];
    assert.ok(key, "the synthetic profile holds one Duo key");
    const keyName = key.name ?? `Key ${key.shortId}`;
    const rename = `Rename ${keyName}`;
    const chat = await relay.client.assistantHistoryWrite?.({ operation: "create", conversationId: SAVED_CHAT, title: "Saved chat" });
    assert.equal(chat?.state, "saved");

    const list = keyListClient(relay.origin);
    const openAccount = async () => {
      await relay.press(() => document, /^Settings$/u);
      const link = await relay.waitFor(accountLink, "the Account section link");
      await act(async () => link.click());
    };
    const closeSettings = () => relay.press(() => document, /^Back to app, Close settings$/u);
    try {
      await screen.mountSurface(list.client, createElement(DashboardApp));
      await loadLazyPages();
      await relay.waitFor(() => document.querySelector("[data-startup-loading]") === null || undefined, "the first screen");
      await relay.waitFor(() => labelled("Settings"), "the Settings button");
      assert.equal(list.reads.length, 0);

      await openAccount();
      const left = await relay.waitFor(() => list.reads[0], "the first Duo key list read");
      assert.ok(duoRow()?.querySelector('[role="status"][aria-label="Loading Duo security keys"]'));
      assert.ok(left.signal, "the Duo key list read carries a cancellation signal");
      assert.equal(left.signal.aborted, false);

      await closeSettings();
      assert.equal(left.signal.aborted, true, "closing Settings cancels the pending Duo key list read");
      const reason: unknown = left.signal.reason;
      assert.ok(typeof reason === "object" && reason !== null && "name" in reason);
      assert.equal(reason.name, "AbortError");
      await act(async () => undefined);
      assert.ok(duoRow() === null, "the Account page is closed");
      assert.equal(document.body.textContent?.includes("Duo keys unavailable"), false);
      assert.deepEqual(list.diagnostics(), []);

      await openAccount();
      await relay.waitFor(() => labelled(rename), "the Duo key after reopening Account");
      assert.equal(list.reads.length, 2);
      assert.equal(list.reads[1]?.signal?.aborted, false);
      assert.equal(duoRowShows("Duo keys unavailable"), false);
      assert.deepEqual(list.diagnostics(), []);

      await closeSettings();
      await openAccount();
      await relay.waitFor(() => duoRowShows("Duo keys unavailable") || undefined, "the failed active read");
      assert.equal(list.reads.length, 3);
      assert.ok(labelled(rename) === undefined, "a failed read shows no key");
      await relay.waitFor(() => list.diagnostics().length > 0 || undefined, "the failed read's diagnostic");
      await relay.press(duoRow, /^Retry$/u);
      await relay.waitFor(() => labelled(rename), "the Duo key after Retry");
      assert.equal(list.reads.length, 4);
      assert.equal(duoRowShows("Duo keys unavailable"), false);
      assert.deepEqual(list.diagnostics(), ["DUO_CREDENTIAL_UNAVAILABLE"]);

      assert.deepEqual(await relay.client.readProfileDuoKeys(scope), before);
      assert.deepEqual(list.blocked, []);
      assert.deepEqual(relay.stored.runs(), []);
      assert.deepEqual(relay.stored.startReceipts(), []);
      assert.deepEqual(relay.stored.writeAttempts(), []);
      assert.equal(relay.stored.writeIntents(), 0);
    } finally { list.release(); }
  }, 180_000);
});
