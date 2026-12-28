// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, Component, createElement, Suspense, useEffect, useSyncExternalStore, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { CodeLoading } from "../../../src/dashboard/lib/code-loading.js";
import { preloadable } from "../../../src/dashboard/lib/preloadable.js";
import { observeResource } from "../../../src/dashboard/state/async-resource.js";
import { PanelBoundary } from "../../../src/dashboard/surfaces/shared/panel-boundary.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; });

async function render(element: ReturnType<typeof createElement>) {
  const host = document.createElement("div");
  root ??= createRoot(host);
  await act(async () => root?.render(createElement(Suspense, { fallback: createElement("i", null, "fallback") }, element)));
  return host;
}

it("renders a preloaded page in the same commit, never through the Suspense fallback", async () => {
  const page = preloadable(async () => ({ label }: { label: string }) => createElement("b", null, label));
  await page.preload();
  const host = document.createElement("div"); root = createRoot(host);
  act(() => root?.render(createElement(Suspense, { fallback: createElement("i", null, "fallback") }, createElement(page.Component, { label: "ready" }))));
  assert.equal(host.innerHTML, "<b>ready</b>");
});

it("keeps a mount that started before the code arrived, so the page never remounts", async () => {
  let release: (() => void) | undefined;
  let mounts = 0;
  function Page({ label }: { label: string }) { useEffect(() => { mounts += 1; }, []); return createElement("b", null, label); }
  const page = preloadable(() => new Promise<typeof Page>(resolve => { release = () => resolve(Page); }));
  const host = await render(createElement(page.Component, { label: "first" }));
  assert.equal(host.textContent, "fallback");
  await act(async () => release?.());
  await render(createElement(page.Component, { label: "second" }));
  assert.equal(mounts, 1);
});

it("tells a subscriber when the code is ready without a Suspense fallback, and reports a failed load", async () => {
  const loads = [Promise.withResolvers<() => ReturnType<typeof createElement>>(), Promise.withResolvers<() => ReturnType<typeof createElement>>()];
  let attempts = 0;
  const page = preloadable(() => loads[attempts++].promise);
  const subscribe = (changed: () => void) => observeResource(page.preload, changed, error => window.reportError(error));
  function Arrival() {
    const ready = useSyncExternalStore(subscribe, page.ready);
    return ready ? createElement(page.Component, {}) : "waiting";
  }
  const reported = vi.fn<(error: unknown) => void>();
  vi.stubGlobal("reportError", reported);
  try {
    const host = await render(createElement(Arrival, { key: "first" }));
    assert.equal(host.textContent, "waiting");
    const failure = new Error("offline");
    await act(async () => loads[0].reject(failure));
    assert.deepEqual(reported.mock.calls, [[failure]]);
    assert.equal(host.textContent, "waiting");
    await act(async () => root?.render(createElement(Suspense, { fallback: "fallback" }, createElement(Arrival, { key: "second" }))));
    await act(async () => loads[1].resolve(() => createElement("b", null, "ready")));
    assert.equal(host.innerHTML, "<b>ready</b>");
    assert.equal(attempts, 2);
  } finally { vi.unstubAllGlobals(); }
});

it("loads again after a failed load", async () => {
  let attempts = 0;
  const page = preloadable(async () => { attempts += 1; if (attempts === 1) throw new Error("offline"); return () => null; });
  await assert.rejects(page.preload(), /offline/);
  await page.preload();
  assert.equal(attempts, 2);
});

it.each([1, 2])("retries only on request after %i mounted import failures", async failures => {
  const Page = () => createElement("b", null, "ready");
  const loads = Array.from({ length: failures + 1 }, () => Promise.withResolvers<typeof Page>());
  let attempts = 0;
  const page = preloadable(() => loads[attempts++].promise);
  const reported = vi.fn<(error: unknown) => void>();
  vi.stubGlobal("reportError", reported);
  try {
    const host = await render(createElement(PanelBoundary, {
      resetKey: "settings",
      sentence: "Could not open Settings",
      children: createElement(Suspense, { fallback: "loading" }, createElement(page.Component, {})),
    }));
    for (const [index, load] of loads.entries()) {
      assert.equal(host.textContent, "loading");
      assert.equal(attempts, index + 1);
      if (index === failures) {
        await act(async () => load.resolve(Page));
        break;
      }
      const error = new Error("offline");
      await act(async () => load.reject(error));
      assert.equal(host.querySelector('[role="alert"]')?.textContent, "Could not open SettingsRetry");
      assert.equal(attempts, index + 1);
      assert.ok(reported.mock.calls.some(([failure]) => failure === error));
      await act(async () => host.querySelector("button")?.click());
    }
    assert.equal(host.innerHTML, "<b>ready</b>");
    assert.equal(attempts, failures + 1);
  } finally {
    vi.unstubAllGlobals();
  }
});

class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override render() { return this.state.failed ? createElement("button", { onClick: () => this.setState({ failed: false }) }, "Retry") : this.props.children; }
}

it("fails code still loading at the deadline into the boundary, whose retry waits on the same load", async () => {
  vi.useFakeTimers();
  try {
    let loads = 0;
    let release: (() => void) | undefined;
    const page = preloadable(() => { loads += 1; return new Promise<() => ReturnType<typeof createElement>>(resolve => { release = () => resolve(() => createElement("b", null, "ready")); }); });
    const host = document.createElement("div"); root = createRoot(host);
    await act(async () => root?.render(createElement(Boundary, null, createElement(Suspense, { fallback: createElement(CodeLoading, { deadlineMs: 1_000 }) }, createElement(page.Component, {})))));
    assert.equal(host.innerHTML, '<span data-loading-layout=""></span>');
    await act(async () => { await vi.advanceTimersByTimeAsync(999); });
    assert.equal(host.innerHTML, '<span data-loading-layout=""></span>');
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    assert.equal(host.textContent, "Retry");
    await act(async () => host.querySelector("button")?.click());
    assert.equal(host.innerHTML, '<span data-loading-layout=""></span>');
    await act(async () => release?.());
    assert.equal(host.textContent, "ready");
    assert.equal(loads, 1);
  } finally { vi.useRealTimers(); }
});
