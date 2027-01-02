import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { JSDOM } from "jsdom";
import { vi } from "vitest";
import { populateGlobal } from "vitest/runtime";

const SCOPED_DOM_GLOBALS = ["IS_REACT_ACT_ENVIRONMENT", "ResizeObserver"] as const;

type ScopedDomOptions = Readonly<{ html: string; url: string; resizeObserver?: boolean; locks?: boolean; beforeUnmount?: () => void }>;
type ScopedDom = Readonly<{ dom: JSDOM; host: HTMLElement; root: Root }>;

class StubResizeObserver { observe() {} unobserve() {} disconnect() {} }

export function snapshotScopedDomGlobals(): ReadonlyMap<string, PropertyDescriptor | undefined> {
  return new Map(SCOPED_DOM_GLOBALS.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
}

function restoreGlobal(key: string, original: PropertyDescriptor | undefined) {
  if (original === undefined) Reflect.deleteProperty(globalThis, key); else Object.defineProperty(globalThis, key, original);
}

export async function withScopedDom<T>(options: ScopedDomOptions, element: () => ReactElement | Promise<ReactElement>, body: (mounted: ScopedDom) => Promise<T>): Promise<T> {
  const saved = snapshotScopedDomGlobals();
  const dom = new JSDOM(options.html, { url: options.url, pretendToBeVisual: true });
  const globals = populateGlobal(globalThis, dom.window, { bindFunctions: true });
  let root: Root | undefined;
  try {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    if (options.locks === true) Reflect.set(dom.window.navigator, "locks", { request: async (_name: string, run: () => unknown) => run() });
    if (options.resizeObserver === true) Reflect.set(globalThis, "ResizeObserver", StubResizeObserver);
    const host = dom.window.document.getElementById("root");
    if (host === null) throw new Error("the scoped DOM html needs a #root element");
    const mounted = createRoot(host);
    root = mounted;
    await act(async () => mounted.render(await element()));
    return await body({ dom, host, root: mounted });
  } finally {
    try {
      options.beforeUnmount?.();
      if (root !== undefined) await act(async () => root?.unmount());
      await vi.dynamicImportSettled();
    } finally {
      dom.window.close();
      for (const key of globals.keys) restoreGlobal(key, globals.originals.get(key));
      for (const [key, original] of saved) restoreGlobal(key, original);
    }
  }
}
