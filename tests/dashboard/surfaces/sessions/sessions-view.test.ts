// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act,createElement } from "react";
import { createRoot,type Root } from "react-dom/client";
import { afterEach,describe,it } from "vitest";
import type { SessionPreviewOperation } from "../../../../src/dashboard/surfaces/sessions/session-preview-contract.js";
import { SessionsView } from "../../../../src/dashboard/surfaces/sessions/sessions-view.js";
import { sessionsSample } from "../../../support/fixtures/dashboard/sessions-sample.js";
import { AddWorkers } from "../../../../src/dashboard/surfaces/sessions/add-workers.js";
import { TooltipProvider } from "../../../../src/dashboard/ds/ui.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

async function settle(action: () => void): Promise<void> {
  await act(async () => action());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}

async function mount(synchronous = false) {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  let operation: SessionPreviewOperation | undefined;
  let calls = 0;
  const render = () => root?.render(createElement(TooltipProvider, null, createElement(AddWorkers, {
    data: { state: "ready", workers: [] }, onAdded: () => undefined,
    workflows: [{ id: "person-lookup", label: "Person Lookup" }],
    operations: operation ? { add: operation } : {},
    onAdd: (workflow, count) => {
      calls++;
      operation = { request: { id: "add-1", target: "add", action: "add", workflow, count, ordinal: 5 },
        state: synchronous ? "confirmed" : "pending", message: "Adding workers" };
      render();
    },
  })));
  await settle(render);
  const trigger = host.querySelector('button[aria-label="Add workers"]');
  assert.ok(trigger instanceof HTMLButtonElement);
  const open = async () => { await settle(() => { trigger.focus(); trigger.click(); }); };
  const dialog = () => {
    const element = document.querySelector('[role="dialog"]');
    assert.ok(element instanceof HTMLElement);
    return element;
  };
  const confirm = async () => {
    const button = [...dialog().querySelectorAll("button")].find(node => /^Add \d+ workers?$/.test(node.textContent ?? ""));
    assert.ok(button instanceof HTMLButtonElement);
    await settle(() => { button.focus(); button.click(); });
    assert.equal(document.querySelector('[role="dialog"]') === null, true, "confirmation closes immediately");
    assert.equal(calls, 1);
  };
  const transition = async (state: SessionPreviewOperation["state"]) => {
    assert.ok(operation);
    operation = { ...operation, state };
    await settle(render);
  };
  return { trigger, open, dialog, confirm, transition, calls: () => calls };
}

describe("Sessions confirmation focus", () => {
  for (const state of ["confirmed", "refused"] as const) {
    it(`returns to the enabled trigger after a pending add becomes ${state}`, async () => {
      const harness = await mount();
      await harness.open(); await harness.confirm();
      assert.equal(harness.trigger.disabled, true);
      assert.ok(document.activeElement !== harness.trigger, "disabled trigger cannot receive return focus");
      await harness.transition(state);
      assert.equal(harness.trigger.disabled, false);
      assert.ok(document.activeElement === harness.trigger, "focus returns to the Add workers trigger");
      assert.equal(document.querySelectorAll("article").length, 0, "the focus handler does not create worker data");
    });
  }

  it("returns focus for synchronous confirmation", async () => {
    const harness = await mount(true);
    await harness.open(); await harness.confirm();
    assert.equal(harness.trigger.disabled, false);
    assert.ok(document.activeElement === harness.trigger, "focus returns to the Add workers trigger");
  });

  it("keeps a pending add locked until it settles", async () => {
    const harness = await mount();
    await harness.open(); await harness.confirm();
    await harness.transition("pending");
    assert.equal(harness.trigger.disabled, true);
    assert.ok(document.activeElement !== harness.trigger, "disabled trigger cannot receive return focus");
    assert.equal(harness.calls(), 1, "focus never resubmits a pending command");
    await harness.transition("confirmed");
    assert.ok(document.activeElement === harness.trigger, "focus returns to the Add workers trigger");
  });

  it("preserves another connected control focused while the add is pending", async () => {
    const harness = await mount();
    await harness.open(); await harness.confirm();
    const other = document.createElement("button");
    other.textContent = "Other action"; document.body.append(other);
    await settle(() => other.focus());
    await harness.transition("confirmed");
    assert.ok(document.activeElement === other, "intervening user focus is retained");
    await settle(() => other.blur());
    await harness.transition("refused");
    assert.ok(document.activeElement !== harness.trigger, "cancelled focus intent stays consumed");
  });

  for (const exit of ["Cancel", "Escape"] as const) {
    it(`preserves default ${exit} focus return without adding workers`, async () => {
      const harness = await mount(); await harness.open();
      if (exit === "Cancel") {
        const cancel = [...harness.dialog().querySelectorAll("button")].find(node => node.textContent === "Cancel");
        assert.ok(cancel);
        await settle(() => cancel.click());
      } else await settle(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
      assert.equal(document.querySelector('[role="dialog"]') === null, true);
      assert.ok(document.activeElement === harness.trigger, "focus returns to the Add workers trigger");
      assert.equal(harness.calls(), 0);
    });
  }
});


it("reveals each Starting card once and preserves the operator's scroll and focus during updates", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const data = sessionsSample("idle5");
  const render = async (state?: SessionPreviewOperation["state"]) => {
    const add: SessionPreviewOperation | undefined = state && {
      request: { id: "add-1", target: "add", action: "add", workflow: "person-lookup", count: 1, ordinal: 6 },
      state, message: "Adding workers",
    };
    await act(async () => root?.render(createElement(TooltipProvider, null, createElement(SessionsView, {
      open: true, data, operations: add ? { add } : {}, onOpenChange: () => undefined, onControl: () => undefined,
    }))));
  };
  await render();
  const strip = host.querySelector<HTMLElement>('[role="group"][aria-label="Workers"]');
  assert.ok(strip);
  strip.focus();
  strip.scrollLeft = 400;
  await render("pending");
  assert.equal(strip.scrollLeft, 0);
  assert.equal(strip.firstElementChild?.getAttribute("aria-label"), "Workers being added");
  assert.ok(strip.firstElementChild?.querySelector('[aria-busy="true"]'));
  assert.equal(host.querySelector('[role="status"]')?.textContent, "Starting a worker for person-lookup.");
  assert.ok(document.activeElement === strip);
  strip.scrollLeft = 240;
  await render("pending");
  assert.equal(strip.scrollLeft, 240);
  await render("refused");
  assert.ok(strip.querySelector("[aria-busy]") === null);
  assert.ok(host.querySelector('[role="status"]') === null);
  assert.equal(strip.scrollLeft, 240);
  await render("pending");
  assert.equal(strip.scrollLeft, 0);
  assert.ok(document.activeElement === strip);
});

it("measures the Sessions separator on each open and keeps its keyboard range across renders", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  let available = 500;
  Object.defineProperty(host, "clientHeight", { get: () => available });
  const render = async (open: boolean) => act(async () => root?.render(createElement(SessionsView, {
    open, data: { state: "ready", workers: [] }, onOpenChange: () => undefined, onControl: () => undefined,
  })));
  const panel = () => host.querySelector<HTMLElement>('section[aria-label="Session Panel"]');
  const grip = () => host.querySelector<HTMLElement>('[role="separator"][aria-label="Resize Sessions"]');
  await render(true);
  const separator = grip();
  assert.ok(separator);
  assert.equal(separator.getAttribute("aria-valuemin"), "120");
  assert.equal(separator.getAttribute("aria-valuemax"), "340");
  separator.focus();
  await act(async () => { separator.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })); });
  assert.equal(panel()?.style.maxHeight, "340px");
  assert.equal(separator.getAttribute("aria-valuenow"), "340");
  assert.ok(document.activeElement === separator);
  available = 700;
  await render(true);
  assert.equal(separator.getAttribute("aria-valuemax"), "340");
  await render(false);
  assert.ok(grip() === null);
  await render(true);
  assert.equal(grip()?.getAttribute("aria-valuemax"), "540");
  assert.equal(grip()?.getAttribute("aria-valuenow"), "340");
  assert.equal(panel()?.style.maxHeight, "340px");
  await render(false);
  available = 260;
  await render(true);
  const smallGrip = grip();
  assert.ok(smallGrip);
  assert.equal(smallGrip.getAttribute("aria-valuemax"), "340");
  await act(async () => { smallGrip.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
  assert.equal(panel()?.style.maxHeight, "120px");
  assert.equal(smallGrip.getAttribute("aria-valuenow"), "120");
  assert.equal(smallGrip.getAttribute("aria-valuemax"), "120");
});

it("shows only one line when there are no workers", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await settle(() => root?.render(createElement(TooltipProvider, null, createElement(SessionsView, {
    open: true, data: { state: "ready", workers: [] }, onOpenChange: () => undefined, onControl: () => undefined,
  }))));
  assert.equal(host.querySelector(".session-body-cards")?.textContent, "No workers yet");
});

it("disables Restart on a read-only session card without repeating the reason", async () => {
  const sample = sessionsSample("attention");
  assert.ok(sample.state === "ready");
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  let controls = 0;
  await settle(() => root?.render(createElement(TooltipProvider, null, createElement(SessionsView, {
    open: true, data: { ...sample, readOnlyReason: "Sample dashboard is read-only." },
    onOpenChange: () => undefined, onControl: () => { controls++; },
  }))));
  const restart = host.querySelector<HTMLButtonElement>('button[aria-label="Restart"]');
  assert.ok(restart);
  assert.equal(restart.disabled, true);
  assert.doesNotMatch(host.querySelector(".session-body")?.textContent ?? "", /read-only/u);
  await settle(() => restart.click());
  assert.equal(controls, 0);
});
