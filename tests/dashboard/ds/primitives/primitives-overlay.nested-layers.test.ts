// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import { Dialog, DialogContent, DialogTrigger, Select, ToastProvider } from "../../../../src/dashboard/ds/ui.js";
import { useToasts } from "../../../../src/dashboard/ds/primitives/toast-model.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
class MeasurementFreeResizeObserver { observe(): void {} unobserve(): void {} disconnect(): void {} }

async function withToasts(children: ReactNode, check: () => Promise<void>) {
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(ToastProvider, { children })));
    await check();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
}

function element(selector: string, container: ParentNode = document): HTMLElement {
  const node = container.querySelector<HTMLElement>(selector);
  assert.ok(node, selector);
  return node;
}

async function escape(target: Element) {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await new Promise(done => setTimeout(done, 10));
  });
}

it("closes a nested Select before its dialog and restores focus and toast access after the dialog closes", async () => {
  function Harness() {
    const { toast } = useToasts();
    return createElement(Dialog, {},
      createElement(DialogTrigger, {
        id: "open-dialog",
        onClick: () => toast({ title: "Run queued", tone: "info", sticky: true }),
      }, "Open dialog"),
      createElement(DialogContent, {
        title: "Run options",
        children: createElement(Select, {
          "aria-label": "Sound",
          children: [
            createElement("option", { key: "on", value: "on" }, "On"),
            createElement("option", { key: "off", value: "off" }, "Off"),
          ],
        }),
      }),
    );
  }

  await withToasts(createElement(Harness), async () => {
    const opener = element("#open-dialog");
    await act(async () => { opener.focus(); opener.click(); });
    const dialog = element('[role="dialog"]');
    const select = element('[aria-label="Sound"]', dialog);
    const viewport = element("[data-ds-toast-viewport]");
    await act(async () => { select.focus(); select.click(); });
    const list = element('[role="listbox"]', dialog);
    assert.equal(select.getAttribute("aria-expanded"), "true");
    assert.equal(viewport.hasAttribute("inert"), true);

    await escape(list);
    assert.equal(select.getAttribute("aria-expanded"), "false");
    assert.equal(dialog.isConnected, true);
    assert.equal(viewport.hasAttribute("inert"), true);

    await escape(select);
    assert.equal(dialog.isConnected, false);
    assert.equal(viewport.hasAttribute("inert"), false);
    assert.ok(document.activeElement === opener);

    const toast = element('[aria-label="Dismiss notification"]', viewport);
    await act(async () => toast.focus());
    assert.ok(document.activeElement === toast);
    await act(async () => toast.click());
    assert.ok(viewport.querySelector('[aria-label="Dismiss notification"]:not([data-ending-style])') === null);
  });
});
