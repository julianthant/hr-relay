// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, it } from "vitest";
import { TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { SESSIONS_CONSOLE_ID } from "../../../../src/dashboard/surfaces/sessions/sessions-context.js";
import { ConsoleToggle } from "../../../../src/dashboard/surfaces/sessions/session-rail-controls.js";
import type { SessionsViewState } from "../../../../src/dashboard/surfaces/sessions/sessions-view-model.js";
import { sessionsSample } from "../../../support/fixtures/dashboard/sessions-sample.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

function mount() {
  const host = document.createElement("div");
  const panel = document.createElement("section");
  panel.id = SESSIONS_CONSOLE_ID;
  panel.tabIndex = -1;
  document.body.append(host, panel);
  root = createRoot(host);
  const asked: boolean[] = [];
  const render = (data: SessionsViewState, open: boolean) => act(async () => root?.render(createElement(TooltipProvider, null,
    createElement(ConsoleToggle, { data, open, onOpenChange: next => asked.push(next) }))));
  const toggle = () => {
    const button = host.querySelector<HTMLButtonElement>('button[aria-label="Sessions console"]');
    assert.ok(button);
    return button;
  };
  const dot = () => host.querySelector("[data-sessions-dot]")?.getAttribute("data-sessions-dot");
  return { panel, asked, render, toggle, dot };
}

describe("the Sessions console toggle", () => {
  it("dots blue while any worker runs and green while workers only wait for runs", async () => {
    const view = mount();
    const active = sessionsSample("active");
    assert.ok(active.state === "ready" && active.workers.some(worker => worker.state === "idle"));
    await view.render(active, false);
    assert.equal(view.dot(), "running", "one running worker outranks idle ones");
    await view.render(sessionsSample("idle"), false);
    assert.equal(view.dot(), "idle");
    await view.render({ state: "ready", workers: [] }, false);
    assert.equal(view.dot(), undefined);
  });

  it("moves focus into the console only when opened by its own click", async () => {
    const view = mount();
    const data = sessionsSample("idle");
    await view.render(data, false);
    await view.render(data, true);
    assert.equal(document.activeElement === view.panel, false, "a console opened from elsewhere leaves focus alone");
    await view.render(data, false);
    await act(async () => view.toggle().click());
    assert.deepEqual(view.asked, [true]);
    await view.render(data, true);
    assert.equal(document.activeElement === view.panel, true, "a click on the toggle moves focus into the console");
  });
});
