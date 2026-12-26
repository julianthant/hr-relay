// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act,createElement,useEffect,useState } from "react";
import { createRoot } from "react-dom/client";
import { it,vi } from "vitest";
import { Notice, ToastProvider } from "../../../../src/dashboard/ds/primitives/primitives-toast.js";
import { useToasts } from "../../../../src/dashboard/ds/primitives/toast-model.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const WATCHER_LINE = "Sample, Avery · sign in again to continue";
class MeasurementFreeResizeObserver { observe(): void {} unobserve(): void {} disconnect(): void {} }

it("a toast is text only and times out unless sticky", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  function Producer() {
    const { toast } = useToasts();
    return createElement("div", {},
      createElement("button", { onClick: () => toast({ tone: "warning", title: WATCHER_LINE }) }, "Plain"),
      createElement("button", { onClick: () => toast({ tone: "danger", sticky: true, title: "Your disk is full." }) }, "Sticky"));
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const press = async (name: string) => {
    const found = [...document.querySelectorAll("button")].find(node => node.textContent === name);
    assert.ok(found, name);
    await act(async () => found.click());
  };
  const cards = () => [...document.querySelectorAll('[data-slot="toast"]')].filter(card => !card.hasAttribute("data-ending-style"));
  try {
    await act(async () => root.render(createElement(ToastProvider, { children: createElement(Producer) })));
    await press("Plain");
    assert.equal(cards().length, 1);
    assert.equal(document.querySelector('[data-slot="toast"]')?.querySelector("button") === null, true);
    const viewport = document.querySelector('[data-ds-toast-viewport="default"]');
    assert.ok(viewport && ["top-3", "left-1/2", "-translate-x-1/2"].every(name => viewport.classList.contains(name)), "every toast sits top centre");
    await act(async () => vi.advanceTimersByTime(3_500));
    assert.equal(cards().length, 0);
    await press("Sticky");
    await act(async () => vi.advanceTimersByTime(120_000));
    assert.equal(cards().length, 1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("announces mount and later toasts once in the same live region", async () => {
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  function Early() {
    const { toast } = useToasts();
    useEffect(() => { toast({ tone: "info", title: "Early" }); }, [toast]);
    return null;
  }
  function Late() {
    const { toast } = useToasts();
    const [mounted, setMounted] = useState(false);
    useEffect(() => setMounted(true), []);
    useEffect(() => { if (mounted) toast({ tone: "info", title: "Late" }); }, [toast, mounted]);
    return null;
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(ToastProvider, { children: [createElement(Early, { key: "early" }), createElement(Late, { key: "late" })] })));
    const region = host.querySelector('[role="region"][aria-label="Notifications"][aria-live="polite"]');
    assert.ok(region);
    assert.deepEqual([...region.querySelectorAll('[data-slot="toast-title"]')].map(title => title.textContent), ["Late", "Early"]);
    assert.deepEqual([...region.querySelectorAll('[role="status"]')].map(card => card.textContent), ["Late", "Early"]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("keeps a stopped-worker warning announced until the condition clears", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const title = "Sample has no worker, open Sessions";
  try {
    await act(async () => root.render(createElement(ToastProvider, {
      children: createElement(Notice, { tone: "warning", title, name: "Sample", sticky: true }),
    })));
    await act(async () => vi.advanceTimersByTime(120_000));
    const warning = host.querySelector('[role="status"] [data-slot="toast-title"]');
    assert.equal(warning?.getAttribute("aria-label"), title);
    assert.equal(warning?.textContent, title);
    await act(async () => root.render(createElement(ToastProvider, { children: null })));
    assert.equal(host.querySelector('[data-slot="toast"]:not([data-ending-style])') === null, true);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
