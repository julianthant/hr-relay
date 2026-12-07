// @vitest-environment jsdom
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { createSessionPreviewPort, type SessionPreviewRequest } from "../../../../src/dashboard/surfaces/sessions/session-preview-command-model.js";
import type { CommandRequest } from "../../../../src/rules/commands/commands.js";
import { DashboardDayWireSchema } from "../../../../src/models/dashboard/projection.js";
import { uuidOf } from "../../../support/helpers/dashboard/mock-world/fixture-day.js";
import { settled, SessionPanelWithToasts, catalog, now, WORKER_ENTRY, dayWith, applied, effectOf, harness } from "../../../support/helpers/dashboard/sessions-served-fixture.js";

it("removes two idle workers from the same workflow while the first removal is in flight", async () => {
  const h = harness(dayWith(2));
  const [first, second] = h.day().workerCards;
  assert.equal(first.workflowId, second.workflowId);
  let release!: () => void;
  const firstRemoval = new Promise<void>(resolve => { release = resolve; });
  h.effect(async command => {
    if ("workerId" in command.target && command.target.workerId === first.workerId) await firstRemoval;
    h.setDay(effectOf(h.day(), command));
    return applied(command);
  });
  const pending = h.port.send({ id: uuidOf(8120), target: first.workerId, action: "remove" });
  const duplicate = await h.port.send({ id: uuidOf(8121), target: first.workerId, action: "remove" });
  const removedSecond = await h.port.send({ id: uuidOf(8122), target: second.workerId, action: "remove" });
  release();
  const removedFirst = await pending;
  assert.equal(duplicate.state, "refused");
  assert.equal(removedSecond.state, "confirmed");
  assert.equal(removedSecond.data?.state, "ready");
  if (removedSecond.data?.state === "ready") assert.deepEqual(removedSecond.data.workers.map(worker => worker.id), [first.workerId]);
  assert.equal(removedFirst.state, "confirmed");
  assert.equal(removedFirst.data?.state, "ready");
  if (removedFirst.data?.state === "ready") assert.deepEqual(removedFirst.data.workers, []);
  assert.equal(h.sent.length, 2);
});

it.each([
  { status: 422, result: { state: "rejected", code: "invalid-state", message: "WORKER_BUSY" }, code: "WORKER_BUSY", via: "direct" },
  { status: 409, result: { state: "conflict", currentVersion: 0, message: "WORKER_TARGET_STALE" }, code: "WORKER_TARGET_STALE", via: "direct" },
  { status: 422, result: { state: "rejected", code: "invalid-state", message: "WORKER_REMOVAL_CHILD_CLOSE_UNPROVED" }, code: "WORKER_REMOVAL_CHILD_CLOSE_UNPROVED", via: "direct" },
  { status: 422, result: { state: "rejected", code: "invalid-state", message: "WORKER_BUSY" }, code: "WORKER_BUSY", via: "audit" },
  { status: 409, result: { state: "conflict", currentVersion: 0, message: "WORKER_TARGET_STALE" }, code: "WORKER_TARGET_STALE", via: "later audit" },
  { status: 422, result: { state: "rejected", code: "invalid-state", message: "PRIVATE_SERVER_DETAIL" }, code: "COMMAND_REFUSED", via: "direct" },
] as const)("shows the $code summary in staff words via $via: as one toast, never a note on the row", async ({ status, result, code, via }) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const h = harness();
  const recorded = (command: CommandRequest) => ({ state: "recorded", request: command, result: { ...result, commandId: command.commandId } });
  h.effect(command => {
    if (via === "direct") return Response.json({ ...result, commandId: command.commandId }, { status });
    if (via === "audit") h.audit(recorded(command));
    throw new Error("connection reset");
  });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(SessionPanelWithToasts, { catalog, binding: h.binding(), open: true, onOpenChange() {} })));
    const button = document.querySelector<HTMLButtonElement>('button[aria-label="Remove worker"]'); assert(button);
    await act(async () => button.click());
    if (via === "later audit") h.audit(recorded(h.sent[0]));
    const card = document.querySelector(WORKER_ENTRY); assert(card);
    const toasts = () => [...document.querySelectorAll('[data-slot="toast"]')].map(toast => toast.textContent ?? "");
    await settled(() => assert.equal(toasts().filter(toast => toast.includes(ERROR_CATALOG[code].text)).length, 1));
    assert.ok(!card.textContent?.includes(ERROR_CATALOG[code].text), "a failed removal leaves no note on the row, only one toast");
    assert.ok(!card.textContent?.includes(code), "the card shows staff words, never the code");
    assert.doesNotMatch(`${card.textContent ?? ""}${toasts().join("")}`, /PRIVATE_SERVER_DETAIL|Check outcome/u);
    assert.equal(h.sent.length, 1);
    assert.equal(h.gets.length, 0);
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

for (const [name, stamp] of [["the browser's request", (command: CommandRequest) => command],
  ["Relay's stamped provenance", (command: CommandRequest) => ({ ...command, source: "dashboard", requestedAt: "2026-08-26T09:00:07.000Z" })]] as const)
it(`removes the card when a lost Remove reply is confirmed by its audit (${name}) and served readback`, async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const h = harness();
  const binding = h.binding();
  h.effect(command => {
    h.setDay(effectOf(h.day(), command));
    h.audit({ state: "recorded", request: stamp(command), result: applied(command) });
    throw new Error("connection reset");
  });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(SessionPanelWithToasts, { catalog, binding, open: true, onOpenChange() {} })));
    const button = document.querySelector<HTMLButtonElement>('button[aria-label="Remove worker"]'); assert(button);
    await act(async () => button.click());
    await settled(() => assert.equal(document.querySelectorAll(WORKER_ENTRY).length, 0));
    assert.equal(h.sent.length, 1);
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it("keeps both removed cards gone when their readbacks arrive out of order", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const h = harness(dayWith(2));
  const binding = h.binding();
  let release!: () => void;
  const firstRead = new Promise<void>(resolve => { release = resolve; });
  h.setRead(async day => { if (day.workerCards.length === 1) await firstRead; return day; });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(SessionPanelWithToasts, { catalog, binding, open: true, onOpenChange() {} })));
    const [first, second] = document.querySelectorAll<HTMLButtonElement>('button[aria-label="Remove worker"]');
    assert(first && second);
    await act(async () => first.click());
    await act(async () => second.click());
    assert.equal(document.querySelectorAll(WORKER_ENTRY).length, 0);
    await act(async () => release());
    assert.equal(document.querySelectorAll(WORKER_ENTRY).length, 0);
    assert.equal(h.sent.length, 2);
  } finally { release(); await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it("a Remove refused after a remount is one toast, never a note on the row, and the row returns", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const h = harness(); let release!: (value: unknown) => void; let original: CommandRequest | undefined;
  h.effect(command => { original = command; return new Promise(resolve => { release = resolve; }); });
  const host = document.createElement("div"); document.body.append(host); let root = createRoot(host);
  const render = () => root.render(createElement(SessionPanelWithToasts, { catalog, binding: h.binding(), open: true, onOpenChange() {} }));
  const toasts = () => [...document.querySelectorAll('[data-slot="toast"]')].map(toast => toast.textContent ?? "");
  try {
    await act(async () => render());
    const remove = [...document.querySelectorAll("button")].find(button => button.getAttribute("aria-label") === "Remove worker"); assert(remove);
    await act(async () => remove.click()); assert(original);
    await act(async () => root.unmount()); root = createRoot(host);
    await act(async () => render());
    assert.match(document.body.textContent ?? "", /Removing/);
    const progress = document.querySelector('[aria-label="Session Panel"] p[role="status"]'); assert(progress);
    assert.match(progress.textContent ?? "", /^Removing .+, .+\.$/u, "the pending Remove is announced");
    await act(async () => { release(Response.json({ state: "rejected", code: "invalid-state", message: "WORKER_BUSY", commandId: original!.commandId }, { status: 422 })); await Promise.resolve(); });
    await settled(() => assert.equal(toasts().filter(toast => toast.includes(ERROR_CATALOG.WORKER_BUSY.text)).length, 1));
    assert.doesNotMatch(document.querySelector(WORKER_ENTRY)?.textContent ?? "", /Removing|Remove requested/u);
    assert.ok(!(document.querySelector(WORKER_ENTRY)?.textContent ?? "").includes(ERROR_CATALOG.WORKER_BUSY.text), "no note on the row");
    assert.equal(progress.textContent, "");
    assert.equal(document.querySelectorAll(WORKER_ENTRY).length, 1);
    assert.equal(h.sent.length, 1);
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it.each(["pending", "lost", "applied"] as const)("follows a Remove still in flight across a remount to its %s outcome by reading it back, without resending", async outcome => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const h = harness(); let release!: (value: unknown) => void; let original: CommandRequest | undefined;
  h.effect(command => { original = command; return new Promise((resolve, reject) => { release = value => { if (value instanceof Error) reject(value); else resolve(value); }; }); });
  const host = document.createElement("div"); document.body.append(host); let root = createRoot(host);
  const render = () => root.render(createElement(SessionPanelWithToasts, { catalog, binding: h.binding(), open: true, onOpenChange() {} }));
  const text = () => document.body.textContent ?? "";
  try {
    await act(async () => render());
    const remove = [...document.querySelectorAll("button")].find(button => button.getAttribute("aria-label") === "Remove worker"); assert(remove);
    await act(async () => remove.click()); assert.equal(h.sent.length, 1); assert(original);
    await act(async () => root.unmount()); root = createRoot(host);
    await act(async () => render());
    assert.match(text(), /Removing/u, "the remounted panel holds the in-flight Remove");
    assert.doesNotMatch(text(), /Check outcome/u);
    await act(async () => { release(outcome === "pending" ? { state: "pending", commandId: original!.commandId } : outcome === "lost" ? new Error("connection reset") : applied(original!)); await Promise.resolve(); });
    assert.equal(document.querySelectorAll(WORKER_ENTRY).length, 1);
    h.setDay(effectOf(h.day(), original));

    await settled(() => {
      assert.doesNotMatch(text(), /Check outcome|Removing/u);
      if (outcome === "applied") assert.equal(document.querySelectorAll(WORKER_ENTRY).length, 0, "its own applied reply confirms once served");
      else { assert.equal(document.querySelectorAll(WORKER_ENTRY).length, 1, "a served removal is no proof for a command with no applied reply"); assert.match(text(), /Couldn't remove this worker\./u); }
    });
    assert.equal(h.sent.length, 1);
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it("hydrates no retained control for another scope", async () => {
  const h = harness(); let release!: (value: unknown) => void;
  h.effect(() => new Promise(resolve => { release = resolve; }));
  const request: SessionPreviewRequest = { id: uuidOf(8900), target: h.day().workerCards[0].workerId, action: "remove" };
  const sent = h.port.send(request); await Promise.resolve();
  assert.deepEqual(h.port.retained?.().map(operation => [operation.request.id, operation.state]), [[uuidOf(8900), "pending"]]);
  const other = createSessionPreviewPort(() => ({ binding: { ...h.binding(), scope: { ...h.scope(), actorId: "other" } }, catalog }));
  assert.deepEqual(other.retained?.(), []);
  release({ state: "pending", commandId: request.id }); await sent;
});

it("hydrates mounted Remove after remount, retains it through outage and a failed phase, and removes only on readback", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const h = harness(); let original: CommandRequest | undefined;
  h.effect(command => { original = command; return applied(command); });
  const host = document.createElement("div"); document.body.append(host); let root = createRoot(host);
  const render = () => root.render(createElement(SessionPanelWithToasts, { catalog, binding: h.binding(), open: true, onOpenChange() {} }));
  const click = async (label: string) => {
    const button = [...document.querySelectorAll("button")].find(button => (button.getAttribute("aria-label") ?? button.textContent?.trim()) === label);
    assert(button, label); await act(async () => button.click());
  };
  try {
    await act(async () => render()); assert.equal(document.querySelectorAll(WORKER_ENTRY).length, 1);
    await click("Remove worker"); assert.equal(h.sent.length, 1); assert(original);
    const pendingDay = h.day();
    await act(async () => root.unmount()); root = createRoot(host);
    await act(async () => render());
    assert.match(document.body.textContent ?? "", /Removing/); assert.doesNotMatch(document.body.textContent ?? "", /Check outcome/); assert.equal(h.sent.length, 1);
    h.setDay(DashboardDayWireSchema.parse({ ...pendingDay, workerAuthority: { state: "unavailable", reason: "missing member", members: pendingDay.workerAuthority.members }, workerCards: [] }));
    await act(async () => render()); assert.equal(document.querySelectorAll(WORKER_ENTRY).length, 0); assert.match(document.body.textContent ?? "", /Sessions are unavailable/); assert.doesNotMatch(document.body.textContent ?? "", /missing member/);
    h.setDay(DashboardDayWireSchema.parse({ ...pendingDay, workerCards: [{ ...pendingDay.workerCards[0], state: "failed", endedAt: now, stopReason: "crashed", currentRun: { state: "present", runId: "00000000-0000-4000-8000-000000009999", traceId: "00000000-0000-4000-8000-000000009998" } }] }));
    await act(async () => render());
    const retry = document.querySelector<HTMLButtonElement>('button[aria-label="Restart"]'); assert(retry?.disabled, "same Remove still locks newest failed card");
    h.setDay(effectOf(pendingDay, original));
    await settled(() => assert.equal(document.querySelectorAll(WORKER_ENTRY).length, 0)); assert.equal(h.sent.length, 1);
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
