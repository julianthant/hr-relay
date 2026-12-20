// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useLayoutEffect, type ComponentPropsWithRef, type FocusEventHandler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, it, vi } from "vitest";
import { RenameableTitle } from "../../../../../src/dashboard/surfaces/shared/rename/renameable-title.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
let latestBlur: FocusEventHandler<HTMLInputElement> | undefined;
vi.mock("../../../../../src/dashboard/ds/ui.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../../src/dashboard/ds/ui.js")>();
  return {
    ...actual,
    Input: (props: ComponentPropsWithRef<typeof actual.Input>) => {
      useLayoutEffect(() => {
        latestBlur = props.onBlur;
      }, [props.onBlur]);
      return createElement(actual.Input, props);
    },
  };
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  latestBlur = undefined;
  document.body.replaceChildren();
});

function mount() {
  const host = document.createElement("div");
  document.body.append(host);
  const mounted = createRoot(host);
  root = mounted;
  const renamed: string[] = [];
  const onRename = (name: string) => { renamed.push(name); };
  const draw = (access: boolean) => act(async () => mounted.render(createElement(RenameableTitle, {
    name: "Jordan",
    ...(access ? { onRename } : {}),
  })));
  const title = () => host.querySelector<HTMLElement>("span");
  const input = () => host.querySelector<HTMLInputElement>('input[aria-label="Run name"]');
  const open = () => act(async () => title()?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  const type = (field: HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return { draw, title, input, open, type, renamed };
}

describe("RenameableTitle", () => {
  it("drops an open rename when rename access is lost and never submits it after access returns", async () => {
    const view = mount();
    await view.draw(true);
    await view.open();
    const abandoned = view.input();
    assert.ok(abandoned, "double-click opens the name field");
    await view.type(abandoned, "Abandoned name");
    await view.draw(false);
    assert.equal(view.input(), null);
    assert.equal(view.title()?.textContent, "Jordan");
    assert.deepEqual(view.renamed, []);
    await view.draw(true);
    assert.equal(view.input(), null, "the editor stays closed after access returns");
    assert.equal(document.activeElement === abandoned, false);
    await act(async () => {
      abandoned.blur();
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    assert.deepEqual(view.renamed, []);
  });

  it("refuses the abandoned blur callback during the access-revoking removal", async () => {
    const view = mount();
    await view.draw(true);
    await view.open();
    const abandoned = view.input();
    assert.ok(abandoned);
    await view.type(abandoned, "Abandoned name");
    assert.equal(document.activeElement === abandoned, true);
    const parent = abandoned.parentNode;
    const blur = latestBlur;
    assert.ok(parent);
    assert.ok(blur);
    const remove = parent.removeChild.bind(parent);
    let dispatchesAtRemoval: number | undefined;
    const removal = vi.spyOn(parent, "removeChild").mockImplementation((child) => {
      if (child === abandoned) {
        abandoned.blur();
        Reflect.apply(blur, undefined, [{ currentTarget: abandoned }]);
        dispatchesAtRemoval = view.renamed.length;
      }
      return remove(child);
    });
    try {
      await view.draw(false);
      assert.equal(dispatchesAtRemoval, 0);
      assert.equal(view.input() === null, true);
      assert.deepEqual(view.renamed, []);
    } finally {
      removal.mockRestore();
    }
  });

  it("starts a fresh rename from the served name after access returns and saves it once on Enter", async () => {
    const view = mount();
    await view.draw(true);
    await view.open();
    const abandoned = view.input();
    assert.ok(abandoned);
    await view.type(abandoned, "Abandoned name");
    await view.draw(false);
    await view.draw(true);
    await view.open();
    const field = view.input();
    assert.ok(field, "a deliberate double-click opens a new name field");
    assert.equal(field.value, "Jordan");
    await view.type(field, "  April contacts  ");
    await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    assert.equal(view.input(), null);
    await act(async () => { field.blur(); });
    assert.deepEqual(view.renamed, ["April contacts"]);
  });

  it("closes once on Escape without saving, even when the field blurs as it unmounts", async () => {
    const view = mount();
    await view.draw(true);
    await view.open();
    const field = view.input();
    assert.ok(field);
    await view.type(field, "Ignored");
    await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await act(async () => { field.blur(); });
    assert.equal(view.input(), null);
    assert.deepEqual(view.renamed, []);
  });
});
