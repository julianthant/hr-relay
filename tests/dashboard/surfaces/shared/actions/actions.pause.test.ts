// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { DashboardAccessContext } from "../../../../../src/dashboard/state/client-context-model.js";
import type { DashboardAccess } from "../../../../../src/dashboard/state/dashboard-access-model.js";
import { QueueButtons } from "../../../../../src/dashboard/surfaces/queue/queue-row-actions.js";
import { RowRevisionSchema } from "../../../../../src/models/dashboard/primitives.js";
import { FIXTURE_DAY_WIRE } from "../../../../support/fixtures/dashboard/fixture-queue.js";
import { ActionDescriptorWireSchema } from "../../../../../src/models/dashboard/actions.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const control = (command: "pause" | "resume", expectedVersion: number) => ActionDescriptorWireSchema.parse({
  key: command, kind: "command", command, expectedVersion, label: command === "pause" ? "Pause" : "Resume",
  intent: "neutral", icon: command, placement: ["footer"] });

function mount(key?: string) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const sent: string[] = [];
  const targets: unknown[] = [];
  const replies: PromiseWithResolvers<boolean>[] = [];
  const access: { value: DashboardAccess } = { value: "installed" };
  const draw = (run: "a" | "b", command: "pause" | "resume" | null, version: number, descriptor = version) => {
    const surface = FIXTURE_DAY_WIRE.queueSurfaces[run === "a" ? 0 : 1];
    const actions = command === null ? [] : [{ ...control(command, descriptor), key: key ?? command }];
    const buttons = createElement(QueueButtons, {
      name: run, surface: { ...surface, rowRevision: RowRevisionSchema.parse(version) }, actions, children: "Other",
      onAction: (action, target) => {
        sent.push(action.kind === "command" ? `${action.command}@${action.expectedVersion}` : action.key);
        targets.push(target);
        const reply = Promise.withResolvers<boolean>();
        replies.push(reply);
        return reply.promise;
      },
    });
    return act(async () => root?.render(createElement(DashboardAccessContext.Provider, { value: access.value }, buttons)));
  };
  const button = () => host.querySelector("button");
  const click = () => act(async () => button()?.click());
  const settle = (confirmed: boolean, index = 0) => act(async () => replies[index].resolve(confirmed));
  return { access, host, sent, targets, draw, button, click, settle, replies };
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

it("discards a queued Resume when another run replaces the row before a late success", async () => {
  const m = mount();
  await m.draw("a", "pause", 7);
  await m.click();
  await m.click();
  await m.draw("b", "pause", 7);
  await m.draw("a", "resume", 8);
  await m.settle(true);
  assert.deepEqual(m.sent, ["pause@7"]);
  assert.deepEqual(m.targets, [{ runId: FIXTURE_DAY_WIRE.queueSurfaces[0].runId, expectedVersion: 7 }]);
});

it.each([
  ["a missing toggle", null, 8, 8],
  ["a newer Pause", "pause", 8, 8],
  ["a mismatched descriptor", "resume", 8, 9],
  ["an unchanged revision", "resume", 7, 7],
  ["an older row", "resume", 6, 6],
] as const)("discards queued Resume after %s even if a valid row follows", async (_, command, version, descriptor) => {
  const m = mount();
  await m.draw("a", "pause", 7);
  await m.click();
  await m.click();
  await m.draw("a", command, version, descriptor);
  await m.draw("a", "resume", 9);
  await m.settle(true);
  assert.deepEqual(m.sent, ["pause@7"]);
});

it("ignores the first reply when a new press owns the same run and revision", async () => {
  const m = mount();
  await m.draw("a", "pause", 7);
  await m.click();
  await m.draw("a", "pause", 8);
  await m.draw("a", "pause", 7);
  await m.click();
  await m.click();
  await m.draw("a", "resume", 9);
  await m.settle(true);
  assert.deepEqual(m.sent, ["pause@7", "pause@7"]);
  await m.settle(true, 1);
  assert.deepEqual(m.sent, ["pause@7", "pause@7", "resume@9"]);
  const runId = FIXTURE_DAY_WIRE.queueSurfaces[0].runId;
  assert.deepEqual(m.targets, [7, 7, 9].map(expectedVersion => ({ runId, expectedVersion })));
});

it("reports rejection and drops the queued Pause after Resume", async () => {
  const reported = vi.fn();
  vi.stubGlobal("reportError", reported);
  const m = mount();
  await m.draw("a", "resume", 7);
  await m.click();
  await m.click();
  await m.draw("a", "pause", 8);
  const error = new Error("Resume refused");
  await act(async () => m.replies[0].reject(error));
  assert.deepEqual(reported.mock.calls, [[error]]);
  assert.deepEqual(m.sent, ["resume@7"]);
});

it("does not dispatch a queued Resume after unmount", async () => {
  const m = mount();
  await m.draw("a", "pause", 7);
  await m.click();
  await m.click();
  await m.draw("a", "resume", 8);
  await act(async () => root?.render(null));
  await m.settle(true);
  assert.deepEqual(m.sent, ["pause@7"]);
});

it("uses the served command when the same button key covers both directions", async () => {
  const m = mount("run-toggle");
  await m.draw("a", "pause", 7);
  await m.click();
  assert.equal(m.button()?.getAttribute("aria-label"), "Resume");
  await m.click();
  await m.settle(true);
  assert.deepEqual(m.sent, ["pause@7"]);
  await m.draw("a", "resume", 8);
  await m.draw("a", "resume", 8);
  assert.deepEqual(m.sent, ["pause@7", "resume@8"]);
  const runId = FIXTURE_DAY_WIRE.queueSurfaces[0].runId;
  assert.deepEqual(m.targets, [{ runId, expectedVersion: 7 }, { runId, expectedVersion: 8 }]);
});

it.each(["sample", "loading", "unavailable"] as const)("forgets queued Resume across %s access even when restored before confirmation", async access => {
  const m = mount();
  await m.draw("a", "pause", 7);
  await m.click();
  await m.click();
  m.access.value = access;
  await m.draw("a", "pause", 7);
  assert.equal(m.button()?.disabled, true);
  await m.click();
  m.access.value = "installed";
  await m.draw("a", "resume", 8);
  await m.settle(true);
  assert.deepEqual(m.sent, ["pause@7"]);
  assert.equal(m.button()?.disabled, false);
  await m.click();
  assert.deepEqual(m.sent, ["pause@7", "resume@8"]);
  const runId = FIXTURE_DAY_WIRE.queueSurfaces[0].runId;
  assert.deepEqual(m.targets, [7, 8].map(expectedVersion => ({ runId, expectedVersion })));
});

it("drops a confirmed queued Pause when the opposite row arrives read-only", async () => {
  const m = mount();
  await m.draw("a", "resume", 7);
  await m.click();
  await m.click();
  await m.settle(true);
  m.access.value = "sample";
  await m.draw("a", "pause", 8);
  assert.equal(m.button()?.disabled, true);
  m.access.value = "installed";
  await m.draw("a", "pause", 8);
  assert.deepEqual(m.sent, ["resume@7"]);
});

it.each([["pause", 6], ["resume", 8]] as const)("blocks an initial %s at revision %i until the descriptor matches", async (command, descriptor) => {
  const m = mount();
  await m.draw("a", command, 7, descriptor);
  assert.equal(m.button()?.disabled, true);
  await m.click();
  assert.deepEqual(m.sent, []);
  await m.draw("a", command, 7);
  assert.equal(m.button()?.disabled, false);
  await m.click();
  assert.deepEqual(m.sent, [`${command}@7`]);
  assert.deepEqual(m.targets, [{ runId: FIXTURE_DAY_WIRE.queueSurfaces[0].runId, expectedVersion: 7 }]);
});

it("ignores superseded success when the latest Pause is refused", async () => {
  const m = mount();
  await m.draw("a", "pause", 7);
  await m.click();
  await m.click();
  m.access.value = "unavailable";
  await m.draw("a", "pause", 7);
  m.access.value = "installed";
  await m.draw("a", "pause", 7);
  await m.click();
  await m.click();
  await m.draw("a", "resume", 8);
  await m.settle(true);
  assert.deepEqual(m.sent, ["pause@7", "pause@7"]);
  await m.settle(false, 1);
  await m.draw("a", "resume", 9);
  assert.deepEqual(m.sent, ["pause@7", "pause@7"]);
  assert.deepEqual(m.targets, [7, 7].map(expectedVersion => ({ runId: FIXTURE_DAY_WIRE.queueSurfaces[0].runId, expectedVersion })));
});

it("reports a rejected queued Resume once without resending it", async () => {
  const reported = vi.fn();
  vi.stubGlobal("reportError", reported);
  const m = mount();
  await m.draw("a", "pause", 7);
  await m.click();
  await m.click();
  await m.draw("a", "resume", 8);
  await m.settle(true);
  const error = new Error("Queued Resume failed");
  await act(async () => {
    const rejection = assert.rejects(m.replies[1].promise, (cause: unknown) => cause === error);
    m.replies[1].reject(error);
    await rejection;
  });
  await m.draw("a", "resume", 8);
  await m.draw("a", "resume", 9);
  assert.deepEqual(reported.mock.calls, [[error]]);
  assert.strictEqual(reported.mock.calls[0][0], error);
  assert.deepEqual(m.sent, ["pause@7", "resume@8"]);
  const runId = FIXTURE_DAY_WIRE.queueSurfaces[0].runId;
  assert.deepEqual(m.targets, [7, 8].map(expectedVersion => ({ runId, expectedVersion })));
});
