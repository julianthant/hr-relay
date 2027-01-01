// @vitest-environment jsdom
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it } from "vitest";
import { ToastProvider, TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { NotificationsPopover } from "../../../../src/dashboard/surfaces/notifications/notifications-popover.js";
import type { NotificationItem } from "../../../../src/dashboard/surfaces/notifications/notifications-view-model.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

const person = (id: string): NotificationItem => ({ id, kind: "run", title: "Run completed", subject: `Person ${id}`, workflow: "Onboarding", detail: "Done.", tone: "positive",
  age: "", at: "2026-08-03T19:00:00.000Z", read: false, action: "Open log", destination: { kind: "none" }, mode: "live", event: { kind: "verified-done", text: "Done" } });
const waiting = (id: string): NotificationItem => ({ ...person(id), title: "Run waiting", detail: "Waiting for hire review.", tone: "warning", priority: true, standing: true, first: true,
  event: { kind: "gate-opened", text: "Waiting for review" } });

async function draw(itemOf = person) {
  const calls: string[] = [];
  let current = itemOf;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const render = (...ids: readonly string[]) => act(async () => root?.render(createElement(TooltipProvider, null, createElement(ToastProvider, null, createElement(NotificationsPopover, {
    state: { state: "ready", items: ids.map(id => current(id)), pinned: [] }, view: { open: true, onOpenChange() {}, show: "all", onShow() {} },
    actions: { onReadAll() {}, onClearAll() {}, onClear: (...erased) => { calls.push(`erase:${erased.join("+")}`); }, onOpen: item => { calls.push(`open:${item.id}`); }, canAct: () => true, canClear: () => true },
  })))));
  await render("a", "b", "c");
  const buttons = () => [...document.querySelectorAll<HTMLButtonElement>("button.notice-main")];
  const eraseAll = () => document.querySelector<HTMLButtonElement>(".notice-row > .notice-line .notice-action button");
  const erase = (key: string) => document.querySelector<HTMLButtonElement>(`li[data-key="${key}"] button[aria-label="Erase"]`);
  const press = (key: string) => act(async () => { document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
  const change = (next: typeof itemOf) => {
    current = next;
    return render("a", "b", "c");
  };
  return { calls, render, change, buttons, erase, eraseAll, press };
}

it("opens a row of several people in place and opens each person's own run", async () => {
  const view = await draw();
  assert.equal(view.buttons().length, 1);
  assert.equal(view.buttons()[0].getAttribute("aria-expanded"), "false");
  await act(async () => view.buttons()[0].click());
  assert.equal(view.buttons()[0].getAttribute("aria-expanded"), "true");
  assert.deepEqual([...document.querySelectorAll(".notice-person .notice-title")].map(name => name.textContent), ["Person a", "Person b", "Person c"]);
  assert.deepEqual(view.calls, [], "looking at the list opens and reads nothing");
  await act(async () => view.buttons()[2].click());
  assert.deepEqual(view.calls, ["open:b"]);
});

it("erases every person of the row with its own bin, and one person with theirs", async () => {
  const view = await draw();
  assert.equal(view.eraseAll()?.getAttribute("aria-label"), "Erase all 3");
  await act(async () => view.eraseAll()?.click());
  await act(async () => view.buttons()[0].click());
  await act(async () => view.erase("b")?.click());
  assert.deepEqual(view.calls, ["erase:a+b+c", "erase:b"]);
  await view.render("a", "c");
  assert.equal(document.activeElement === view.buttons()[2], true, "focus lands on the next person");
  await act(async () => view.erase("c")?.click());
  await view.render("a");
  assert.equal(document.activeElement === view.buttons()[0], true, "one person left is a plain row again");
});

it("gives a row of people who still wait no bin of its own, and erases one person at a time", async () => {
  const view = await draw(waiting);
  await view.render("a", "b");
  const row = () => document.querySelector<HTMLElement>(".notice-row");
  assert.equal(view.buttons().length, 1);
  assert.equal(view.eraseAll() === null, true);
  assert.deepEqual([row()?.dataset.clearable, row()?.querySelector<HTMLElement>(".notice-line")?.dataset.clearable], [undefined, undefined], "the time stays");
  await act(async () => view.buttons()[0].click());
  assert.deepEqual([...document.querySelectorAll(".notice-action button")].map(bin => bin.getAttribute("aria-label")), ["Erase", "Erase"]);
  await act(async () => view.erase("a")?.click());
  assert.deepEqual(view.calls, ["erase:a"]);
  await view.render("b");
  assert.equal(view.eraseAll()?.getAttribute("aria-label"), "Erase", "one waiting person left keeps the bin");
  assert.equal(row()?.dataset.clearable, "true");
});

it("moves with the arrow keys, opens with Right and closes with Left", async () => {
  const view = await draw();
  await act(async () => view.buttons()[0].focus());
  await view.press("ArrowRight");
  await view.press("ArrowDown");
  await view.press("ArrowDown");
  assert.equal(document.activeElement === view.buttons()[2], true);
  await view.press("ArrowUp");
  await view.press("ArrowLeft");
  assert.equal(document.activeElement === view.buttons()[0], true);
  await view.press("ArrowLeft");
  assert.equal(view.buttons().length, 1);
});

it("keeps the age of a focused row readable by assistive technology while Erase covers it", () => {
  const css = readFileSync(resolve(import.meta.dirname, "../../../../src/dashboard/surfaces/notifications/notifications-popover.css"), "utf8");
  const covered = css.split("\n").find(line => line.startsWith(".notice-line[data-clearable]:is(:hover, :focus-within) .notice-age"));
  assert(covered);
  assert.match(covered, /\{ opacity: 0; \}$/u);
  assert.doesNotMatch(css, /visibility:|display: none/u);
});

it("keeps focus on the same notice when its mode becomes known", async () => {
  const unknown = (id: string): NotificationItem => {
    const { mode: _mode, ...rest } = person(id);
    return { ...rest, event: { kind: "verified-done", text: `Done ${id}` } };
  };
  const view = await draw(unknown);
  await act(async () => view.buttons()[1].focus());
  await view.change(id => ({ ...unknown(id), mode: "live" }));
  assert.equal(document.activeElement === view.buttons()[1], true);
  assert.equal(document.activeElement?.closest("li")?.getAttribute("data-id"), "b");
});

it("keeps a row open and focus on its person when the row's key changes", async () => {
  const view = await draw();
  await act(async () => view.buttons()[0].click());
  await act(async () => view.buttons()[2].focus());
  await view.change(id => ({ ...person(id), read: true }));
  assert.equal(view.buttons()[0].getAttribute("aria-expanded"), "true");
  assert.equal(document.activeElement?.closest("li")?.getAttribute("data-key"), "b");
});
