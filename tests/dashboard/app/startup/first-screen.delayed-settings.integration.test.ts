// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { it, vi } from "vitest";
import { chatGptStatusFixture } from "../../../support/helpers/chatgpt-status-fixture.js";

const form = '#dashboard-settings-content .settings-compact-form';
const leaf = '[data-slot="skeleton"]';

function generalLoading(host: HTMLElement, waiting: boolean) {
  const region = host.querySelector(form + '[aria-label="Loading general"][aria-busy="true"][data-loading-layout]');
  assert.ok(region);
  assert.equal(region.classList.contains("invisible"), waiting);
  const leaves = [...region.querySelectorAll(leaf)];
  assert.ok(leaves.length > 0);
  for (const part of leaves) assert.equal(part.classList.contains("invisible"), waiting);
  const outside = [...host.querySelectorAll(leaf)].filter(part => !part.closest(form) && !part.closest(".invisible, [hidden]"));
  assert.equal(outside.length, 0);
}

async function click(host: HTMLElement, selector: string) {
  const button = host.querySelector<HTMLElement>(selector);
  assert.ok(button);
  await act(async () => button.click());
}

async function advance(ms: number) {
  await act(async () => vi.advanceTimersByTimeAsync(ms));
}

function deferSettingsCode() {
  vi.resetModules();
  const code = Promise.withResolvers<void>();
  vi.doMock(import("../../../../src/dashboard/surfaces/settings/settings.js"), async importOriginal => {
    await code.promise;
    return importOriginal();
  });
  return code;
}

it.each([250, 299, 300])("keeps the General opening delay when Settings code arrives at %i ms", async handoff => {
  const code = deferSettingsCode();
  const { active, dashboardServer, start } = await import("./startup-harness.js");
  const server = dashboardServer();
  const read = Promise.withResolvers<void>();
  const refresh = Promise.withResolvers<void>();
  let requests = 0;
  const app = await start({ "/api/v1/profile/state": () => Response.json(active) }, async (url, init) => {
    const { pathname, search } = new URL(url);
    if (pathname === "/api/v1/settings/editable" && !search) {
      requests++;
      await (requests > 3 ? refresh.promise : read.promise);
    }
    return server(url, init);
  });
  const { host } = app;
  try {
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), { timeout: 10_000 });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await click(host, "#settings-gear");
    assert.equal(requests, 0);
    await advance(Math.min(handoff, 299));
    if (handoff === 300) {
      generalLoading(host, true);
      await advance(1);
      generalLoading(host, false);
    }
    await act(async () => {
      code.resolve();
      await vi.dynamicImportSettled();
    });
    assert.equal(requests, 1);
    if (handoff < 300) {
      generalLoading(host, true);
      await advance(299 - handoff);
      generalLoading(host, true);
      await advance(1);
    }
    generalLoading(host, false);
    await click(host, '[aria-label="Close settings"]');
    await advance(100);
    assert.equal(host.querySelectorAll(form).length, 0);
    await click(host, "#settings-gear");
    generalLoading(host, true);
    await advance(250);
    await click(host, '[aria-label="Close settings"]');
    await click(host, "#settings-gear");
    await advance(50);
    generalLoading(host, true);
    await advance(249);
    generalLoading(host, true);
    assert.equal(requests, 3);
    await act(async () => read.resolve());
    assert.ok(host.querySelector("form.settings-compact-form"));
    await advance(1);
    assert.equal(host.querySelectorAll(form + " " + leaf).length, 0);
    await click(host, '[aria-label="Close settings"]');
    await click(host, "#settings-gear");
    assert.ok(host.querySelector("form.settings-compact-form"));
    assert.equal(requests, 4);
    await advance(300);
    assert.equal(host.querySelectorAll(form + " " + leaf).length, 0);
    await act(async () => refresh.resolve());
  } finally {
    code.resolve();
    read.resolve();
    refresh.resolve();
    vi.useRealTimers();
    await app.stop();
    vi.doUnmock("../../../../src/dashboard/surfaces/settings/settings.js");
  }
});

function assistantLayout(host: HTMLElement, rows: number) {
  const group = host.querySelector('#dashboard-settings-content .ds-form-group[aria-label="Assistant"]');
  assert.ok(group);
  assert.equal(group.querySelectorAll(":scope > .settings-compact-row").length, rows);
  assert.equal(group.firstElementChild?.textContent?.includes("Connection"), rows === 3);
}

it.each([
  { section: "display", deepLink: false, rows: 2 },
  { section: "display", deepLink: false, rows: 3 },
  { section: "annual-dates", deepLink: true, rows: 2 },
  { section: "annual-dates", deepLink: true, rows: 3 },
])("keeps $rows Assistant rows across $section code and editor loading", async ({ section, deepLink, rows }) => {
  const code = deferSettingsCode();
  const { active, dashboardServer, start } = await import("./startup-harness.js");
  const server = dashboardServer();
  const read = Promise.withResolvers<void>();
  const status = chatGptStatusFixture({ state: "signed-out" });
  const account = rows === 2 ? status : { ...status, assistantAccess: { mode: "subscription", apiKeyAvailable: false } };
  const route = "/?settings=" + section;
  const app = await start({
    "/api/v1/profile/state": () => Response.json(active),
    "/api/v1/settings/chatgpt-account": () => Response.json(account),
  }, async (url, init) => {
    const { pathname, search } = new URL(url);
    if (pathname === "/api/v1/settings/editable" && !search) await read.promise;
    return server(url, init);
  }, deepLink ? route : "/");
  const { host } = app;
  try {
    if (deepLink) {
      await vi.waitFor(() => assistantLayout(host, rows), { timeout: 10_000 });
      assert.deepEqual(app.frames, ["loading"]);
    } else {
      await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), { timeout: 10_000 });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const state: unknown = window.history.state;
      await act(async () => {
        window.history.pushState(state, "", route);
        window.dispatchEvent(new PopStateEvent("popstate", { state }));
      });
      await advance(250);
      generalLoading(host, true);
      assistantLayout(host, rows);
    }
    await act(async () => {
      code.resolve();
      await vi.dynamicImportSettled();
    });
    assistantLayout(host, rows);
    assert.ok(host.querySelector(form + "[data-loading-layout]"));
    if (deepLink) assert.deepEqual(app.frames, ["loading"]);
    else {
      await advance(49);
      generalLoading(host, true);
      await advance(1);
      generalLoading(host, false);
    }
    await act(async () => read.resolve());
    assert.ok(host.querySelector("form.settings-compact-form"));
    assistantLayout(host, rows);
    if (deepLink) assert.deepEqual(app.frames, ["loading", "dashboard"]);
  } finally {
    code.resolve();
    read.resolve();
    vi.useRealTimers();
    await app.stop();
    vi.doUnmock("../../../../src/dashboard/surfaces/settings/settings.js");
  }
});

it("keeps the original Settings code deadline when General changes to Account", async () => {
  const code = deferSettingsCode();
  const { active, dashboardServer, start } = await import("./startup-harness.js");
  const app = await start({ "/api/v1/profile/state": () => Response.json(active) }, dashboardServer());
  const reported: unknown[] = [];
  vi.stubGlobal("reportError", (error: unknown) => reported.push(error));
  try {
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), { timeout: 10_000 });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await click(app.host, "#settings-gear");
    await advance(19_000);
    generalLoading(app.host, false);
    const state: unknown = window.history.state;
    await act(async () => {
      window.history.pushState(state, "", "/?settings=account");
      window.dispatchEvent(new PopStateEvent("popstate", { state }));
    });
    await advance(999);
    assert.ok(app.host.querySelector('[aria-label="Loading page"][data-loading-layout]'));
    assert.equal(app.host.querySelectorAll(form).length, 0);
    assert.equal(reported.length, 0);
    await advance(1);
    assert.match(app.host.textContent ?? "", /Could not open Settings/u);
    assert.match(String(reported[0]), /Page code did not load within 20000 ms/u);
  } finally {
    vi.useRealTimers();
    await app.stop();
    vi.unstubAllGlobals();
    code.resolve();
    vi.doUnmock("../../../../src/dashboard/surfaces/settings/settings.js");
  }
});
