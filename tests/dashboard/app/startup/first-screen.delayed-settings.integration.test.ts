// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { it, vi } from "vitest";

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

it.each([250, 299, 300])("keeps the General opening delay when Settings code arrives at %i ms", async handoff => {
  vi.resetModules();
  const code = Promise.withResolvers<void>();
  vi.doMock(import("../../../../src/dashboard/surfaces/settings/settings.js"), async importOriginal => {
    await code.promise;
    return importOriginal();
  });
  const { active, dashboardServer, start } = await import("./startup-harness.js");
  const server = dashboardServer();
  const read = Promise.withResolvers<void>();
  let requests = 0;
  const app = await start({ "/api/v1/profile/state": () => Response.json(active) }, async (url, init) => {
    if (new URL(url).pathname === "/api/v1/settings/editable" && !new URL(url).search) {
      requests++;
      await read.promise;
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
    await advance(299);
    generalLoading(host, true);
    await act(async () => read.resolve());
    assert.ok(host.querySelector("form.settings-compact-form"));
    await advance(1);
    assert.equal(host.querySelectorAll(form + " " + leaf).length, 0);
    await click(host, '[aria-label="Close settings"]');
    await click(host, "#settings-gear");
    assert.ok(host.querySelector("form.settings-compact-form"));
    await advance(300);
    assert.equal(host.querySelectorAll(form + " " + leaf).length, 0);
  } finally {
    code.resolve();
    read.resolve();
    vi.useRealTimers();
    await app.stop();
    vi.doUnmock("../../../../src/dashboard/surfaces/settings/settings.js");
  }
});
