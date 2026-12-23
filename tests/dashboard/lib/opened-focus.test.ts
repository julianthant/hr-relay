// @vitest-environment jsdom
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, it } from "vitest";
import { ConfirmDialog } from "../../../src/dashboard/ds/primitives/primitives-overlay.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

function Harness() {
  const [open, setOpen] = useState(false);
  return createElement("div", null,
    createElement("button", { id: "opener", onClick: () => setOpen(true) }, "Delete"),
    createElement(ConfirmDialog, {
      open,
      onOpenChange: setOpen,
      title: "Delete this run?",
      description: "Its log is removed.",
      confirmLabel: "Delete run",
      onConfirm: () => undefined,
    }));
}

let root: Root;
let host: HTMLElement;

beforeEach(async () => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(Harness)));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function openWith(input: Event): Promise<HTMLElement> {
  const opener = host.querySelector<HTMLButtonElement>("#opener");
  assert.ok(opener);
  await act(async () => {
    opener.dispatchEvent(input);
    opener.click();
  });
  const cancel = document.querySelector<HTMLElement>("[data-confirm-cancel]");
  assert.ok(cancel);
  assert.equal(document.activeElement === cancel, true);
  return cancel;
}

const mouse = () => new MouseEvent("pointerdown", { bubbles: true });
const key = (name: string) => new KeyboardEvent("keydown", { key: name, bubbles: true });
const quiet = (target: HTMLElement) => target.matches("[data-quiet-focus]");

describe("focus in a surface that just opened", () => {
  it("draws no ring after the mouse, and draws it at the next key press", async () => {
    const cancel = await openWith(mouse());
    assert.equal(quiet(cancel), true);
    await act(async () => cancel.dispatchEvent(key("Shift")));
    assert.equal(quiet(cancel), false);
    assert.equal(document.activeElement === cancel, true);
  });

  it("draws the ring at once after the keyboard", async () => {
    await act(async () => document.body.dispatchEvent(mouse()));
    assert.equal(quiet(await openWith(key("Enter"))), false);
  });

  it("draws the ring when focus comes back after leaving", async () => {
    const cancel = await openWith(mouse());
    await act(async () => cancel.blur());
    assert.equal(quiet(cancel), false);
  });

  it("hides the ring of a quiet control in the theme", () => {
    const tokens = readFileSync(resolve(import.meta.dirname, "../../../src/dashboard/ds/theme/tokens.css"), "utf8");
    assert.match(tokens, /\[data-quiet-focus\]\[data-quiet-focus\]:focus-visible \{\s*outline: none;/u);
  });
});
