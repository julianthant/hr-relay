// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it } from "vitest";
import { DashboardAccessContext } from "../../../../../src/dashboard/state/client-context-model.js";
import { DashboardClientProvider } from "../../../../../src/dashboard/state/client-context.js";
import { FixtureCommandBinding } from "../../../../support/helpers/dashboard/command-binding.js";
import { inertDashboardClient } from "../../../../support/fixtures/dashboard/shell-story-fixtures.js";
import { FooterActions } from "../../../../../src/dashboard/surfaces/shared/actions/actions.js";
import { QueueDateCheckContext } from "../../../../../src/dashboard/surfaces/shared/actions/action-toggle-model.js";
import { ActionDescriptorWireSchema } from "../../../../../src/models/dashboard/actions.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); document.body.replaceChildren(); });

const control = (command: "pause" | "resume", expectedVersion: number) => ActionDescriptorWireSchema.parse({
  key: command, kind: "command", command, expectedVersion, label: command === "pause" ? "Pause" : "Resume",
  intent: "neutral", icon: command, placement: ["footer"] });

function mount() {
  const host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
  const client = inertDashboardClient();
  const sent: string[] = [];
  const pending: ((confirmed: boolean) => void)[] = [];
  const draw = (runId: string, command: "pause" | "resume", version: number, options?: { access?: "sample"; actorId?: string; checking?: boolean }) => {
    const access = options?.access ?? "installed";
    const actorId = options?.actorId ?? "local-operator";
    const footer = createElement(FooterActions, {
      actions: [control(command, version)], target: { runId, expectedVersion: version },
      onAction: action => {
        sent.push(action.kind === "command" ? `${action.command}@${action.expectedVersion}` : action.key);
        return new Promise<boolean>(resolve => pending.push(resolve));
      },
    });
    const checking = options?.checking ?? false;
    const queue = createElement(QueueDateCheckContext.Provider, { value: checking }, createElement("div", { inert: checking }, footer));
    const binding = createElement(FixtureCommandBinding, { actorId, children: queue });
    const dashboard = createElement(DashboardClientProvider, { client, children: binding });
    return act(async () => root?.render(createElement(DashboardAccessContext.Provider, { value: access }, dashboard)));
  };
  const button = () => host.querySelector("button");
  const click = () => act(async () => button()?.click());
  const settle = (confirmed: boolean) => act(async () => {
    const respond = pending.shift();
    assert.ok(respond);
    respond(confirmed);
  });
  return { host, sent, draw, button, click, settle };
}

it("Pause shows an enabled Resume on the next render", async () => {
  const m = mount(); await m.draw("a", "pause", 7);
  assert.equal(m.button()?.getAttribute("aria-label"), "Pause");
  await m.click();
  assert.equal(m.button()?.getAttribute("aria-label"), "Resume");
  assert.equal(m.button()?.disabled, false);
  assert.doesNotMatch(m.host.innerHTML, /animate-spin|after this step/);
});

it("keeps Resume after the command confirms before the stream moves, and sends a pressed Resume once against the fresh descriptor", async () => {
  const m = mount(); await m.draw("a", "pause", 7);
  await m.click();
  await m.click();
  assert.deepEqual(m.sent, ["pause@7"]);
  await m.settle(true);
  assert.equal(m.button()?.getAttribute("aria-label"), "Resume");
  assert.deepEqual(m.sent, ["pause@7"]);
  await m.draw("a", "resume", 8);
  assert.deepEqual(m.sent, ["pause@7", "resume@8"]);
  await m.draw("a", "resume", 8);
  assert.deepEqual(m.sent, ["pause@7", "resume@8"]);
});

it("holds a queued Resume until the Pause confirms when the stream arrives first", async () => {
  const m = mount(); await m.draw("a", "pause", 7);
  await m.click(); await m.click();
  await m.draw("a", "resume", 8);
  assert.deepEqual(m.sent, ["pause@7"]);
  await m.settle(true);
  assert.deepEqual(m.sent, ["pause@7", "resume@8"]);
});

it("queues a Resume clicked after the stream update until the Pause confirms, then sends it once", async () => {
  const m = mount(); await m.draw("a", "pause", 7);
  await m.click();
  await m.draw("a", "resume", 8);
  assert.equal(m.button()?.getAttribute("aria-label"), "Resume");
  await m.click();
  assert.deepEqual(m.sent, ["pause@7"]);
  await m.settle(true);
  assert.deepEqual(m.sent, ["pause@7", "resume@8"]);
  await m.draw("a", "resume", 8);
  assert.deepEqual(m.sent, ["pause@7", "resume@8"]);
});

it("drops a queued Resume when the stream arrives first and the Pause is then refused", async () => {
  const m = mount(); await m.draw("a", "pause", 7);
  await m.click(); await m.click();
  await m.draw("a", "resume", 8);
  await m.settle(false);
  assert.deepEqual(m.sent, ["pause@7"]);
});

it("sends nothing extra when Resume was not pressed during the interval", async () => {
  const m = mount(); await m.draw("a", "pause", 7);
  await m.click(); await m.settle(true); await m.draw("a", "resume", 8);
  assert.deepEqual(m.sent, ["pause@7"]);
  assert.equal(m.button()?.getAttribute("aria-label"), "Resume");
});

it("restores Pause and drops a queued Resume when the Pause is refused", async () => {
  const m = mount(); await m.draw("a", "pause", 7);
  await m.click(); await m.click();
  await m.settle(false);
  assert.equal(m.button()?.getAttribute("aria-label"), "Pause");
  assert.deepEqual(m.sent, ["pause@7"]);
});

it("does not show Resume on another run at the same revision", async () => {
  const m = mount(); await m.draw("a", "pause", 7);
  await m.click();
  await m.draw("b", "pause", 7);
  assert.equal(m.button()?.getAttribute("aria-label"), "Pause");
});

it.each(["read-only access", "a different operator"])("requires a fresh Resume after %s interrupts a pending Pause", async interruption => {
  const m = mount();
  await m.draw("a", "pause", 7);
  await m.click();
  await m.click();
  assert.deepEqual(m.sent, ["pause@7"]);
  if (interruption === "read-only access") {
    await m.draw("a", "pause", 7, { access: "sample" });
    assert.equal(m.button()?.disabled, true);
  } else {
    await m.draw("a", "pause", 7, { actorId: "other-operator" });
  }
  await m.draw("a", "pause", 7);
  await m.settle(true);
  await m.draw("a", "resume", 8);
  assert.equal(m.button()?.getAttribute("aria-label"), "Resume");
  assert.equal(m.button()?.disabled, false);
  assert.deepEqual(m.sent, ["pause@7"]);
  await m.click();
  await m.settle(true);
  await m.draw("a", "pause", 9);
  assert.deepEqual(m.sent, ["pause@7", "resume@8"]);
});

it.each(["during", "after"])("requires a fresh Resume when the row and confirmation arrive %s a date recheck", async arrival => {
  const m = mount();
  await m.draw("a", "pause", 7);
  await m.click();
  await m.click();
  await m.draw("a", "pause", 7, { checking: true });
  if (arrival === "after") await m.draw("a", "pause", 7);
  await m.draw("a", "resume", 8, { checking: arrival === "during" });
  await m.settle(true);
  assert.deepEqual(m.sent, ["pause@7"]);
  await m.draw("a", "resume", 8);
  assert.deepEqual(m.sent, ["pause@7"]);
  await m.click();
  assert.deepEqual(m.sent, ["pause@7", "resume@8"]);
});

it("keeps a newer Pause pending when an expired Pause confirms at the same revision", async () => {
  const m = mount();
  await m.draw("a", "pause", 7);
  await m.click();
  await m.draw("a", "pause", 7, { access: "sample" });
  await m.draw("a", "pause", 7);
  await m.click();
  await m.click();
  await m.settle(true);
  await m.draw("a", "resume", 8);
  assert.deepEqual(m.sent, ["pause@7", "pause@7"]);
  await m.settle(true);
  assert.deepEqual(m.sent, ["pause@7", "pause@7", "resume@8"]);
});
