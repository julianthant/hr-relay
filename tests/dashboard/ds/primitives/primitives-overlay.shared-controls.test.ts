// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, it, vi } from "vitest";
import { ConfirmDialog, Dialog, DialogContent, DialogFooter } from "../../../../src/dashboard/ds/primitives/primitives-overlay.js";
import { Popover, PopoverContent, PopoverTrigger } from "../../../../src/dashboard/ds/primitives/primitives-popover.js";
import { TakeoverFrame } from "../../../../src/dashboard/ds/primitives/primitives-surface.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

describe("Dialog and ConfirmDialog", () => {
  async function mount(node: ReturnType<typeof createElement>) {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(node));
    return async () => { await act(async () => root.unmount()); host.remove(); };
  }
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');

  it("sizes sm 520, md 560, lg 880 and always shows a close X", async () => {
    for (const [size, width] of [["sm", 520], ["md", 560], ["lg", 880]] as const) {
      const unmount = await mount(createElement(Dialog, { open: true },
        createElement(DialogContent, { size, title: "Title", children: createElement(DialogFooter, null, "x") })));
      const surface = dialog();
      assert.ok(surface, size);
      assert.ok(surface.className.includes(`max-w-[${width}px]`), `${size}: ${surface.className}`);
      assert.ok(surface.querySelector('button[aria-label="Close"]'), `${size} has no close X`);
      assert.match(surface.querySelector("h2")?.className ?? "", /font-semibold/u);
      assert.match(surface.querySelector("h2")?.className ?? "", /--ds-dialog-title-size/u);
      assert.match(surface.className, /rounded-\[var\(--ds-radius-dialog\)\]/u);
      assert.doesNotMatch(surface.className, /(^|\s)border(\s|$)/u, `${size} has a border`);
      await unmount();
    }
  });

  it("gives lg the Start run header and footer measures", async () => {
    const unmount = await mount(createElement(Dialog, { open: true },
      createElement(DialogContent, { size: "lg", title: "Start run", children: createElement(DialogFooter, null, "x") })));
    const surface = dialog();
    assert.ok(surface);
    assert.equal(surface.getAttribute("data-band"), "true");
    assert.match(surface.querySelector("header")?.className ?? "", /group-data-\[size=lg\]\/dialog:h-\[73px\]/u);
    assert.match(surface.querySelector("footer")?.className ?? "", /group-data-\[size=lg\]\/dialog:h-\[57px\]/u);
    await unmount();
  });

  it("asks a plain question, focuses Cancel first and names the red button for the action", async () => {
    let confirmed = 0;
    function Harness() {
      const [open, setOpen] = useState(true);
      return createElement(ConfirmDialog, {
        open, onOpenChange: setOpen, destructive: true, title: "Delete this run?",
        description: "Its log is removed.", confirmLabel: "Delete run", onConfirm: () => { confirmed += 1; },
      });
    }
    const unmount = await mount(createElement(Harness));
    const surface = dialog();
    assert.ok(surface);
    assert.match(surface.className, /max-w-\[520px\]/u);
    assert.equal(surface.querySelector("h2")?.textContent, "Delete this run?");
    assert.equal(surface.querySelector("p")?.textContent, "Its log is removed.");
    assert.ok(surface.querySelector('button[aria-label="Close"]'));
    const buttons = [...surface.querySelectorAll<HTMLButtonElement>("footer button")];
    assert.deepEqual(buttons.map(button => button.textContent), ["Cancel", "Delete run"]);
    assert.equal(document.activeElement === buttons[0], true);
    assert.match(buttons[1].className, /--ds-danger/u);
    assert.doesNotMatch(buttons[0].className, /--ds-danger/u);
    await act(async () => buttons[1].click());
    assert.equal(confirmed, 1);
    await unmount();
  });
});

async function withEntryFrames(check: (root: ReturnType<typeof createRoot>) => Promise<void>) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  try {
    await check(root);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    host.remove();
  }
}

async function nextFrame() {
  assert.equal(vi.getTimerCount(), 1);
  await act(async () => { vi.advanceTimersToNextFrame(); });
}

it.each([0, 1])("cancels takeover entry after %i frames and starts fresh on reopen", async frames => {
  await withEntryFrames(async root => {
    const open = () => act(async () => root.render(createElement(TakeoverFrame, { label: "Records", children: "Rows" })));
    const phase = () => document.querySelector('[aria-label="Records"]')?.getAttribute("data-demo-enter");
    await open();
    if (frames === 1) await nextFrame();
    assert.equal(phase(), "from");
    assert.equal(vi.getTimerCount(), 1);
    await act(async () => root.render(null));
    assert.equal(phase(), undefined);
    assert.equal(vi.getTimerCount(), 0);

    await open();
    assert.equal(phase(), "from");
    await nextFrame();
    assert.equal(phase(), "from");
    await nextFrame();
    assert.equal(phase(), "to");
    assert.equal(vi.getTimerCount(), 0);
  });
});

it("cancels popover entry on close and enters at the new placement on immediate reopen", async () => {
  await withEntryFrames(async root => {
    const render = (open: boolean, side: "bottom" | "right") => act(async () => root.render(
      createElement(Popover, { open },
        createElement(PopoverTrigger, null, "Options"),
        createElement(PopoverContent, { title: "Options", side, children: "Filters" })),
    ));
    const popup = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Options"]');
    await render(true, "bottom");
    const first = popup();
    assert.ok(first);
    assert.equal(first.dataset.side, "bottom");
    assert.ok(first.classList.contains("opacity-0"));
    assert.equal(vi.getTimerCount(), 1);
    await render(false, "bottom");
    assert.equal(first.isConnected, false);
    assert.equal(vi.getTimerCount(), 0);

    await render(true, "right");
    const reopened = popup();
    assert.ok(reopened && reopened !== first);
    assert.equal(reopened.dataset.side, "right");
    assert.ok(reopened.classList.contains("opacity-0"));
    assert.ok(reopened.classList.contains("scale-[0.97]"));
    await nextFrame();
    assert.ok(reopened.isConnected);
    assert.ok(reopened.classList.contains("opacity-100"));
    assert.ok(reopened.classList.contains("scale-100"));
    assert.equal(vi.getTimerCount(), 0);
    await render(false, "right");
    await render(true, "bottom");
    assert.equal(vi.getTimerCount(), 1);
    await act(async () => root.render(null));
    assert.ok(!popup());
    assert.equal(vi.getTimerCount(), 0);
  });
});
