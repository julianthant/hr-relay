// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { it, vi } from "vitest";
import { active, dashboardServer, start } from "./startup-harness.js";

const explicitPreload = vi.hoisted(() => vi.fn());
vi.mock(import("../../../../src/dashboard/lib/preloadable.js"), async importOriginal => {
  const original = await importOriginal();
  const preloadable: typeof original.preloadable = load => {
    const page = original.preloadable(load);
    return { ...page, preload: () => {
      explicitPreload();
      return page.preload();
    } };
  };
  return { preloadable };
});

const code = vi.hoisted(() => Promise.withResolvers<void>());
vi.mock(import("../../../../src/dashboard/surfaces/activity/activity.js"), async importOriginal => {
  await code.promise;
  return importOriginal();
});

it("reserves the Analytics heading and toolbar on first selection while the report code loads", async () => {
  const server = dashboardServer();
  const app = await start({}, (url, init) => new URL(url).pathname === "/api/v1/profile/state" ? Response.json(active) : server(url, init));
  try {
    await vi.waitFor(() => assert.equal(app.frames.at(-1), "dashboard"), { timeout: 10_000 });
    assert.equal(explicitPreload.mock.calls.length, 0, "revealing the dashboard only loads rendered components");
    await act(async () => app.host.querySelector<HTMLElement>("#settings-gear")?.click());
    const link = await vi.waitFor(() => {
      const entry = app.host.querySelector<HTMLElement>('a[href="?settings=activity"]');
      assert.ok(entry);
      return entry;
    }, { timeout: 10_000 });
    assert.equal(explicitPreload.mock.calls.length, 0, "opening Settings does not preload its other sections");
    await act(async () => link.click());
    const pane = app.host.querySelector("#dashboard-settings-content");
    assert.ok(pane);
    const loading = pane.querySelector('[aria-label="Loading page"][role="status"][aria-busy="true"][data-loading-layout]');
    assert.ok(loading);
    assert.equal(loading.textContent, "");
    assert.equal(loading.querySelectorAll('[data-slot="skeleton"]').length, 3);
    await act(async () => code.resolve());
    await vi.waitFor(() => assert.equal(pane.querySelector("h1")?.textContent, "Analytics"), { timeout: 10_000 });
    assert.equal(loading.isConnected, false);
  } finally {
    code.resolve();
    await app.stop();
  }
});
