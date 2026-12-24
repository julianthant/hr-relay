// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act,createElement } from "react";
import { createRoot } from "react-dom/client";
import { it,vi } from "vitest";
import { ToastProvider } from "../../../../src/dashboard/ds/primitives/primitives-toast.js";
import { useToasts } from "../../../../src/dashboard/ds/primitives/toast-model.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
class MeasurementFreeResizeObserver { observe(): void {} unobserve(): void {} disconnect(): void {} }

const NAME = "Hiring tracker 2027-28 for College Ten.xlsx";
const SENTENCE = `${NAME} is not a supported workbook`;

it("draws one line that shortens a file name at its end only and names the whole sentence, dismisses a plain failure after reading time, and replaces a toast for the same action", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  function Producer() {
    const { toast } = useToasts();
    return createElement("div", {},
      createElement("button", { onClick: () => toast({ tone: "danger", title: SENTENCE, name: NAME }) }, "Fail"),
      createElement("button", { onClick: () => toast({ tone: "danger", title: "Could not sync the tracker", key: "sync" }) }, "SyncFail"),
      createElement("button", { onClick: () => toast({ tone: "success", title: "Synced the tracker", key: "sync" }) }, "SyncOk"),
    );
  }
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  const press = async (name: string) => { const found = [...document.querySelectorAll("button")].find(node => node.textContent === name); assert.ok(found, name); await act(async () => found.click()); };
  const cards = () => [...document.querySelectorAll('[data-slot="toast"]')].filter(card => !card.hasAttribute("data-ending-style"));
  try {
    await act(async () => root.render(createElement(ToastProvider, { children: createElement(Producer) })));

    await press("Fail");
    const title = document.querySelector('[data-slot="toast-title"]');
    assert.equal(title?.textContent, SENTENCE);
    assert.equal(title?.getAttribute("aria-label"), SENTENCE, "a screen reader reads the whole sentence");
    const [, shrinks, end] = [...title?.children ?? []];
    assert.equal(shrinks?.textContent, NAME, "the whole name gives way, at its end");
    assert.equal(shrinks?.classList.contains("text-ellipsis"), true);
    assert.equal(end?.textContent, " is not a supported workbook");
    assert.equal(end?.classList.contains("shrink-0"), true, "the words around the name stay whole");
    const card = document.querySelector<HTMLElement>('[data-slot="toast"]');
    assert.ok(card);
    assert.ok(shrinks);
    Object.defineProperty(shrinks, "clientWidth", { value: 100 });
    Object.defineProperty(shrinks, "scrollWidth", { value: 200 });
    shrinks.setAttribute("style", "overflow-x: hidden");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    await act(async () => card.focus());
    assert.equal(document.querySelector(".ds-tooltip")?.textContent?.startsWith(SENTENCE), true, "focus on the toast opens the whole sentence");
    await act(async () => card.blur());
    assert.equal(document.querySelectorAll('[data-slot="toast"] [data-slot]').length, 3, "content, icon and one sentence");

    await press("Fail"); await press("Fail");
    assert.equal(cards().length, 1);

    await act(async () => vi.advanceTimersByTime(12_500));
    assert.equal(cards().length, 0);

    await press("SyncFail"); await press("SyncFail");
    assert.equal(cards().length, 1);
    await press("SyncOk");
    assert.equal(cards().length, 1);
    assert.match(cards()[0]?.textContent ?? "", /Synced the tracker/);
  } finally { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); }
});
