// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it } from "vitest";
import { ToastProvider, TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { foldRows, inboxProjection } from "../../../../src/dashboard/state/inbox-wiring-adapter.js";
import { NotificationsPopover } from "../../../../src/dashboard/surfaces/notifications/notifications-popover.js";
import { useNotificationRailModel } from "../../../../src/dashboard/surfaces/notifications/notification-rail-model.js";
import { withCommandNotices, type NotificationItem, type NotificationsState } from "../../../../src/dashboard/surfaces/notifications/notifications-view-model.js";
import { NotificationWireSchema } from "../../../../src/models/dashboard/notification-wire.js";
import { failureId, now as nowIso, row as wireRow } from "../../../support/helpers/dashboard/inbox-wiring-harness.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); });

const item = (id: string, extra: Partial<NotificationItem> = {}): NotificationItem => ({ id, kind: "run", title: "Run failed", subject: "EID 10555001", workflow: "Person Lookup", detail: "CRM sign-in failed.",
  tone: "danger", priority: true, age: "2 min ago", read: false, action: "Open log", destination: { kind: "none" }, ...extra });
const ITEMS = [item("failed", { count: 3 }), item("read", { read: true }), item("gone", { read: true, gone: true }),
  item("storage", { kind: "storage", title: "Storage needs attention", subject: "", workflow: "", detail: "Relay could not save everything.", tone: "warning", count: 213 })];

async function draw(state: NotificationsState, show: "all" | "unread" = "all", current: (id: string) => boolean = () => true) {
  const calls: string[] = [];
  const host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
  function MountedInbox({ state, canAct }: { state: NotificationsState; canAct: (id: string) => boolean }) {
    const [tab, setTab] = useState(show);
    const rail = useNotificationRailModel({
      open: true, setOpen() {}, onOpenNotification() {},
      served: {
        state, notice: "", canAct, canClear: canAct,
        onPublication: () => () => undefined,
        async readAll() { calls.push("read-all"); },
        async clear(...ids) {
          calls.push(`clear:${ids.join("+")}`);
          return true;
        },
        async clearAll() { calls.push("clear-all"); },
        open(opened) { calls.push(`open:${opened.id}`); },
      },
    });
    return createElement(NotificationsPopover, {
      state: rail.state, view: { open: true, onOpenChange: rail.changeOpen, show: tab, onShow: setTab },
      actions: { onReadAll: rail.onReadAll, onClearAll: () => rail.onClearAll(tab), onClear: rail.onClear, onOpen: rail.onOpenItem,
        canAct: rail.canAct, canClear: rail.canClear },
    });
  }
  const rerender = (next: NotificationsState, acts = current) => act(async () => root?.render(createElement(TooltipProvider, null,
    createElement(ToastProvider, null, createElement(MountedInbox, { state: next, canAct: acts })))));
  await rerender(state);
  const groups = () => [...document.querySelectorAll("section.notice-group")].map(group => [
    group.getAttribute("aria-label"), [...group.querySelectorAll<HTMLElement>(".notice-row")].map(row => row.dataset.id),
  ]);
  const row = (index: number) => { const found = document.querySelectorAll<HTMLElement>("li.notice-row")[index]; assert(found); return found; };
  return { host, calls, groups, row, rerender };
}

it("lists unread failures and waits under Needs you and everything read under Earlier, with a dot on the bell", async () => {
  const view = await draw({ state: "ready", items: ITEMS, pinned: [] });
  assert.deepEqual(view.groups(), [["Needs you", ["failed", "storage"]], ["Earlier", ["read", "gone"]]]);
  assert(view.host.querySelector('button[aria-label="Notifications, 2 unread"]'));
  assert.equal(view.row(0).dataset.unread, "true");
  assert.equal(view.row(2).dataset.unread, undefined);
  assert(view.host.querySelector(".notice-bell-dot"), "a dot marks unread notifications");
  assert.equal(view.host.querySelector(".notice-bell")?.textContent, "");
});

it("keeps a standing notice under Needs you and archive rows out of Earlier, and clears an Earlier row by keyboard through the served command", async () => {
  const items = [item("storage", { kind: "storage", title: "Storage needs attention", tone: "warning", read: true, standing: true }), item("old", { read: true }), item("archive", { read: true, readOnlyHistory: true })];
  const view = await draw({ state: "ready", items, pinned: [] });
  assert.deepEqual(view.groups(), [["Needs you", ["storage"]], ["Earlier", ["old"]], ["History", ["archive"]]]);
  assert(view.row(0).querySelector('button[aria-label="Erase"]'));
  const clear = view.row(1).querySelector<HTMLButtonElement>('button[aria-label="Erase"]');
  assert(clear, "an Earlier row has Clear");
  await act(async () => clear.focus());
  assert.ok(document.activeElement === clear, "Clear takes keyboard focus");
  await act(async () => { clear.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); clear.click(); });
  assert.deepEqual(view.calls, ["clear:old"]);
  await view.rerender({ state: "ready", items: [items[0], items[2]], pinned: [] });
  assert.deepEqual(view.groups(), [["Needs you", ["storage"]], ["History", ["archive"]]]);
});

it("groups by priority and standing state, preserves bell count on Unread, and ignores retired pinned gaps", async () => {
  const view = await draw({
    state: "ready",
    items: [
      item("failed"),
      item("waiting", { tone: "warning", read: true, standing: true }),
      item("read-failure", { read: true }),
      item("non-priority-failure", { priority: false }),
      item("history", { read: true, readOnlyHistory: true }),
    ],
    pinned: [{ id: "sample-gap", title: "History gap", detail: "Some events could not be recovered." }],
  });
  assert.deepEqual(view.groups(), [["Needs you", ["failed", "waiting"]], ["Earlier", ["read-failure", "non-priority-failure"]], ["History", ["history"]]]);
  const unreadTab = document.querySelector<HTMLInputElement>('.ds-segment input[value="unread"]');
  assert(unreadTab);
  await act(async () => unreadTab.click());
  assert.deepEqual(view.groups(), [["Needs you", ["failed"]], ["Earlier", ["non-priority-failure"]]]);
  assert(view.host.querySelector('button[aria-label="Notifications, 2 unread"]'));
  assert.ok(!document.body.textContent?.includes("History gap"));
});

it.each([
  { state: "loading" },
  { state: "unavailable", reason: "offline" },
] as const)("lists a local command notice while the served inbox is $state", async inbox => {
  const recovery = item("command:k", {
    kind: "command", title: "Result unconfirmed", subject: "", workflow: "", detail: "1 run", tone: "warning",
    standing: true, action: "",
  });
  const view = await draw(withCommandNotices(inbox, [recovery]));
  assert.deepEqual(view.groups(), [["Needs you", ["command:k"]]]);
  assert.equal(view.row(0).querySelector(".notice-title")?.textContent, "Result unconfirmed");
  assert.equal(view.row(0).querySelector(".notice-detail")?.textContent, "1 run");
  assert.ok(view.row(0).querySelector('button[aria-label="Erase"]') === null);
  const readAll = document.querySelector<HTMLButtonElement>('button[aria-label="Mark all read"]');
  assert(readAll);
  await act(async () => readAll.click());
  assert.deepEqual(view.calls, ["read-all"]);
  await view.rerender(withCommandNotices(inbox, [{ ...recovery, read: true }]));
  assert.deepEqual(view.groups(), [["Needs you", ["command:k"]]]);
  assert(view.host.querySelector('button[aria-label="Notifications, 0 unread"]'));
  assert.equal(document.querySelectorAll(".notice-row").length, 1);
  assert(document.querySelector(inbox.state === "loading" ? '[aria-label="Loading notifications"]' : '.notice-empty [role="alert"]'), "the panel still says the inbox is not there");
});

it("distinguishes a loading or unavailable inbox from an empty inbox", async () => {
  const view = await draw({ state: "loading" });
  assert(view.host.querySelector('button[aria-label="Notifications loading"]'));
  assert.deepEqual(view.groups(), []);
  await view.rerender({ state: "unavailable", reason: "offline" });
  assert(view.host.querySelector('button[aria-label="Notifications unavailable"]'));
  assert.equal(document.querySelector('.notice-popover-scroll [role="alert"]')?.textContent, "Could not load notifications");
  assert.equal(document.querySelector(".notice-popover-scroll")?.textContent, "Could not load notifications");
  assert.deepEqual(view.groups(), []);
  await view.rerender({ state: "ready", items: [], pinned: [] });
  assert(view.host.querySelector('button[aria-label="Notifications, 0 unread"]'));
  assert(document.body.textContent?.includes("No notifications"));
  assert.deepEqual(view.groups(), []);
});

it("draws no dot on the bell with nothing unread", async () => {
  const view = await draw({ state: "ready", items: [item("read", { read: true })], pinned: [] });
  assert(view.host.querySelector('button[aria-label="Notifications, 0 unread"]'));
  assert.ok(view.host.querySelector(".notice-bell-dot") === null);
});

it("draws the unread dot inside the bell's own drawing at the size of the plain bell", async () => {
  const view = await draw({ state: "ready", items: [item("one")], pinned: [] });
  const drawing = () => view.host.querySelector<SVGElement>(".notice-bell svg");
  assert(view.host.querySelector(".notice-bell svg circle"), "the dot is a circle of the bell's svg");
  const unread = ["width", "height", "viewBox", "stroke-width"].map(name => drawing()?.getAttribute(name));
  assert(drawing()?.classList.contains("size-4"));
  await view.rerender({ state: "ready", items: [item("one", { read: true })], pinned: [] });
  assert.ok(view.host.querySelector(".notice-bell svg circle") === null);
  assert.deepEqual(["width", "height", "viewBox", "stroke-width"].map(name => drawing()?.getAttribute(name)), unread);
  assert(drawing()?.classList.contains("size-4"));
});

it("shows no number on the bell and keeps the exact count in its name", async () => {
  const view = await draw({ state: "ready", items: Array.from({ length: 140 }, (_, index) => item(`n${String(index)}`)), pinned: [] });
  assert(view.host.querySelector('button[aria-label="Notifications, 140 unread"]'));
  assert.equal(view.host.querySelector(".notice-bell")?.textContent, "");
});

it("shows repeats as one row with a count, and a storage notice with its title leading and no workflow", async () => {
  const view = await draw({ state: "ready", items: ITEMS, pinned: [] });
  assert.equal(view.row(0).querySelector(".notice-title")?.textContent, "Run failed");
  assert.equal(view.row(0).querySelector(".notice-detail")?.textContent, "EID 10555001 in Person Lookup, 3 times · CRM sign-in failed.");
  assert(view.row(0).textContent?.startsWith("Run failed, unread. "), "the read state is read out with the event");
  const storage = view.row(1);
  assert.equal(storage.querySelector(".notice-title")?.textContent, "Storage needs attention");
  assert.equal(storage.querySelector(".notice-detail")?.textContent, "213 times · Relay could not save everything.");
});

it("renders a storage notice as plain text with Clear and no open button", async () => {
  const view = await draw({ state: "ready", items: ITEMS, pinned: [] });
  assert.ok(view.row(1).querySelector("button.notice-main") === null);
  assert.ok(view.row(1).querySelector('button[aria-label="Erase"]'));
});

it("opens a row, offers no read toggle, and marks all read", async () => {
  const view = await draw({ state: "ready", items: ITEMS, pinned: [] });
  await act(async () => view.row(0).querySelector<HTMLButtonElement>("button.notice-main")?.click());
  assert.ok(document.querySelector('button[aria-label^="Mark as"]') === null);
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Mark all read"]')?.click());
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Clear all"]')?.click());
  assert.deepEqual(view.calls, ["open:failed", "read-all", "clear-all"]);
});

it("shows history without Erase or bell count even when it matches a native notice", async () => {
  const now = "2026-08-03T17:00:00.000Z";
  const localId = "00000000-0000-4000-8000-000000000101";
  const base = { kind: "notification", trigger: "failed", notificationId: localId, actorId: "local-operator",
    channel: "ping", count: 1, publicationId: "a".repeat(64), severity: "error", title: "Run failed",
    context: { state: "available", workflow: "Person Lookup", subject: "Fixture" }, revision: 1,
    link: { kind: "run", runId: "00000000-0000-4000-8000-000000000102" } };
  const local = NotificationWireSchema.parse({ ...base, state: "unread", readState: "unread", occurredAt: "2026-08-03T16:00:00.000Z" });
  const archivedId = "00000000-0000-4000-8000-000000000103";
  const archived = NotificationWireSchema.parse({ ...base, notificationId: archivedId, state: "read", readState: "read",
    occurredAt: now, readOnlyHistory: true });
  const view = await draw(inboxProjection(foldRows([archived, local]), now).state);
  assert(view.host.querySelector('button[aria-label="Notifications, 1 unread"]'));
  assert.deepEqual(view.groups(), [["Needs you", [localId]], ["History", [archivedId]]]);
  assert.ok(view.row(1).querySelector(".notice-action") === null);
  await act(async () => view.row(1).querySelector<HTMLButtonElement>("button.notice-main")?.click());
  await act(async () => view.row(0).querySelector<HTMLButtonElement>("button.notice-main")?.click());
  assert.deepEqual(view.calls, [`open:${archivedId}`, `open:${localId}`]);
});

it("says a deleted run was deleted on its own row, which opens nothing and has no Dismiss", async () => {
  const view = await draw({ state: "ready", items: ITEMS, pinned: [] });
  const gone = view.row(3);
  assert.equal(gone.dataset.gone, "true");
  assert.equal(gone.querySelector(".notice-detail")?.textContent, "EID 10555001 in Person Lookup · This run was deleted");
  assert.ok(gone.querySelector("button.notice-main") === null);
  assert.ok(document.querySelector('button[aria-label="Dismiss"]') === null);
});

it("opens with focus on the panel, so the All / Unread filter shows its selected option and no focus ring", async () => {
  await draw({ state: "ready", items: ITEMS, pinned: [] });
  assert.ok(document.activeElement === document.querySelector('[role="dialog"][aria-label="Notifications"]'), "the panel takes focus");
  const options = [...document.querySelectorAll<HTMLInputElement>('.ds-segment input[type="radio"]')];
  assert.deepEqual(options.map(option => [option.value, option.checked]), [["all", true], ["unread", false]]);
});

it("filters to unread and disables Mark all read when nothing is unread", async () => {
  const view = await draw({ state: "ready", items: ITEMS.map(entry => ({ ...entry, read: true })), pinned: [] }, "unread");
  assert.deepEqual(view.groups(), []);
  assert(document.body.textContent?.includes("No unread notifications"));
  assert.equal(document.querySelector<HTMLButtonElement>('button[aria-label="Mark all read"]')?.disabled, true);
  assert.equal(document.querySelector<HTMLButtonElement>('button[aria-label="Clear all"]')?.disabled, true);
});

it("names the header actions by icon only and offers Clear on every row but history", async () => {
  const items = [item("failed"), item("waiting", { title: "Run waiting", tone: "warning", standing: true }), item("history", { read: true, readOnlyHistory: true })];
  const view = await draw({ state: "ready", items, pinned: [] });
  for (const label of ["Mark all read", "Clear all"]) {
    const button = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    assert.equal(button?.textContent, "", `${label} shows no text`);
  }
  assert(view.row(0).querySelector('button[aria-label="Erase"]'));
  assert(view.row(1).querySelector('button[aria-label="Erase"]'), "a standing notice has Clear");
  assert.ok(view.row(2).querySelector(".notice-action") === null, "history has no actions");
  await act(async () => view.row(0).querySelector<HTMLButtonElement>('button[aria-label="Erase"]')?.click());
  assert.deepEqual(view.calls, ["clear:failed"]);
});

it("keeps Clear as the last action of a row marked clearable, so it shows without hover", async () => {
  const items = [item("failed"), item("history", { read: true, readOnlyHistory: true })];
  const view = await draw({ state: "ready", items, pinned: [] });
  assert.equal(view.row(0).dataset.clearable, "true");
  assert.equal(view.row(0).querySelector(".notice-action > :last-child")?.getAttribute("aria-label"), "Erase");
  assert.equal(view.row(1).dataset.clearable, undefined);
});

it("dims Clear all when only standing notices are listed", async () => {
  await draw({ state: "ready", items: [item("waiting", { tone: "warning", standing: true })], pinned: [] });
  assert.equal(document.querySelector<HTMLButtonElement>('button[aria-label="Clear all"]')?.disabled, true);
  assert.equal(document.querySelector<HTMLButtonElement>('button[aria-label="Mark all read"]')?.disabled, false);
});

it("moves focus to the next row after a clear, then to the header once the list is empty", async () => {
  const items = [item("a"), item("b"), item("c")];
  const view = await draw({ state: "ready", items, pinned: [] });
  await act(async () => view.row(0).querySelector<HTMLButtonElement>('button[aria-label="Erase"]')?.click());
  await view.rerender({ state: "ready", items: items.slice(1), pinned: [] });
  assert.ok(document.activeElement === view.row(0).querySelector(".notice-main"), "focus lands on the row that took its place");
  assert.equal(view.row(0).dataset.id, "b");
  await act(async () => view.row(1).querySelector<HTMLButtonElement>('button[aria-label="Erase"]')?.click());
  await view.rerender({ state: "ready", items: [items[1]], pinned: [] });
  assert.ok(document.activeElement === view.row(0).querySelector(".notice-main"), "the last row falls back to the one before it");
  await act(async () => view.row(0).querySelector<HTMLButtonElement>('button[aria-label="Erase"]')?.click());
  await view.rerender({ state: "ready", items: [], pinned: [] });
  assert.ok(document.activeElement === document.querySelector("header.notice-popover-head"), "focus moves to the header");
  assert(document.body.textContent?.includes("No notifications"), "the empty state is the panel's own");
});

it("skips a deleted row when moving focus after a clear, and falls back to the header when only deleted rows remain", async () => {
  const items = [item("a"), item("gone", { gone: true }), item("c")];
  const view = await draw({ state: "ready", items, pinned: [] });
  await act(async () => view.row(0).querySelector<HTMLButtonElement>('button[aria-label="Erase"]')?.click());
  await view.rerender({ state: "ready", items: items.slice(1), pinned: [] });
  assert.ok(document.activeElement === view.row(1).querySelector("button.notice-main"), "focus skips the deleted row that cannot take it");
  await act(async () => view.row(1).querySelector<HTMLButtonElement>('button[aria-label="Erase"]')?.click());
  await view.rerender({ state: "ready", items: [items[1]], pinned: [] });
  assert.ok(document.activeElement === document.querySelector("header.notice-popover-head"), "no row can take focus, so the header does");
});

it("moves focus to the first row left after Clear all, or to the header when none is left", async () => {
  const items = [item("a"), item("waiting", { tone: "warning", standing: true })];
  const view = await draw({ state: "ready", items, pinned: [] });
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Clear all"]')?.click());
  assert.deepEqual(view.calls, ["clear-all"]);
  await view.rerender({ state: "ready", items: [items[1]], pinned: [] });
  assert.ok(document.activeElement === view.row(0).querySelector("button.notice-main"), "the standing row left takes focus");
  assert.equal(view.row(0).dataset.id, "waiting");
});

it("offers clears only on rows that are current, and restores focus past disabled rows", async () => {
  const items = [item("local-a"), item("served"), item("local-b")];
  const local = (id: string) => id.startsWith("local");
  const clearAll = () => document.querySelector<HTMLButtonElement>('button[aria-label="Clear all"]');
  const clearOf = (view: Awaited<ReturnType<typeof draw>>, index: number) => view.row(index).querySelector<HTMLButtonElement>('button[aria-label="Erase"]');
  const view = await draw({ state: "ready", items, pinned: [] });
  assert.equal(clearOf(view, 1)?.disabled, false);
  await view.rerender({ state: "ready", items, pinned: [] }, local);
  assert.equal(clearOf(view, 1)?.disabled, true, "a row whose inbox is not current cannot be cleared");
  assert.equal(clearAll()?.disabled, false, "Clear all still acts on the local rows");
  await act(async () => clearOf(view, 0)?.click());
  await view.rerender({ state: "ready", items: items.slice(1), pinned: [] }, local);
  assert.ok(document.activeElement === view.row(1).querySelector("button.notice-main"), "focus skips the disabled row");
  await act(async () => clearOf(view, 1)?.click());
  await view.rerender({ state: "ready", items: [items[1]], pinned: [] }, local);
  assert.ok(document.activeElement === document.querySelector("header.notice-popover-head"), "only a disabled row is left");
  assert.equal(clearAll()?.disabled, true, "nothing listed can be cleared");
});

const sampleId = (n: number) => `00000000-0000-4000-8000-00000000090${n}`;
const savePending = (n: number, subject: string, workflow = "Separations", count = 1) => wireRow("write-parked", {
  notificationId: sampleId(n), title: "Write parked", count, link: { kind: "run", runId: sampleId(n) }, context: { state: "available", subject, workflow },
});
const texts = (selector: string) => [...document.querySelectorAll(selector)].map(node => node.textContent);

it("shows the workflow once for a run known only by its workflow label, and other subjects in their workflow", async () => {
  const wires = [savePending(1, "Separations"), savePending(2, "Morrow, Bea"), savePending(3, "10555001"), savePending(4, "Separations", "Onboarding")];
  const { state } = inboxProjection(foldRows(wires), nowIso);
  await draw(state);
  assert.deepEqual(texts(".notice-row .notice-title"), Array<string>(4).fill("Save not confirmed"));
  assert.deepEqual(texts(".notice-row .notice-detail"), ["Separations", "Bea Morrow in Separations", "ID 10555001 in Separations", "Separations in Onboarding"]);
  assert.equal(texts("button.notice-main")[0]?.split("Separations").length, 2, "the button's name says the workflow once");
  assert(state.state === "ready");
  assert.equal(state.items[0].subject, "Separations", "an alert still names the workflow");
});

it.each([
  { state: "a dry run", mode: "dry-run" as const, gone: false, count: 1, expected: "Separations · Dry run" },
  { state: "a deleted run", mode: "live" as const, gone: true, count: 1, expected: "Separations · This run was deleted" },
  { state: "a repeated save", mode: "live" as const, gone: false, count: 3, expected: "Separations, 3 times" },
])("keeps the details of $state after a workflow shown once", async ({ mode, gone, count, expected }) => {
  const modes = new Map([[sampleId(1), mode]]);
  const groups = foldRows([savePending(1, "Separations", "Separations", count)], modes);
  await draw(inboxProjection(groups, nowIso, { modes, gone: new Set(gone ? [sampleId(1)] : []) }).state);
  assert.deepEqual(texts(".notice-row .notice-detail"), [expected]);
});

it("counts runs without a name beside named people and lists each by its workflow once", async () => {
  const modes = new Map([1, 2, 3].map(n => [sampleId(n), "live" as const]));
  const inbox = (...wires: ReturnType<typeof savePending>[]) => inboxProjection(foldRows(wires, modes), nowIso, { modes }).state;
  const view = await draw(inbox(savePending(1, "Morrow, Bea"), savePending(2, "Separations"), savePending(3, "Separations")));
  assert.deepEqual(texts(".notice-row .notice-detail"), ["Bea Morrow and 2 more in Separations"]);
  await act(async () => document.querySelector<HTMLButtonElement>("button.notice-main")?.click());
  assert.deepEqual(texts(".notice-person .notice-title"), ["Bea Morrow", "Separations", "Separations"]);
  await view.rerender(inbox(savePending(1, "Morrow, Bea", "Onboarding"), savePending(2, "Separations"), savePending(3, "Onboarding", "Onboarding")));
  assert.deepEqual(texts(".notice-row > .notice-line .notice-detail"), ["Bea Morrow and 2 more"]);
  assert.deepEqual(texts(".notice-person .notice-title"), ["Bea Morrow", "Separations", "Onboarding"]);
  assert.deepEqual(texts(".notice-person .notice-detail"), ["Onboarding"]);
});

it("counts one failure of three runs without a name as three runs and opens each", async () => {
  const modes = new Map([1, 2, 3].map(n => [sampleId(n), "live" as const]));
  const failed = (n: number, context: Record<string, string>) => wireRow("run-failed", {
    notificationId: sampleId(n), title: "Run failed", summary: "UCPath could not be reached.",
    context: { workflow: "Separations", ...context }, link: { kind: "failure", runId: sampleId(n), failureId },
  });
  const labelled = { state: "available", subject: "Separations" };
  const groups = foldRows([failed(1, labelled), failed(2, labelled), failed(3, { state: "workflow-only" })], modes);
  const view = await draw(inboxProjection(groups, nowIso, { modes }).state);
  assert.deepEqual(texts(".notice-row .notice-detail"), ["3 runs in Separations"]);
  await act(async () => document.querySelector<HTMLButtonElement>("button.notice-main")?.click());
  assert.deepEqual(texts(".notice-person .notice-title"), ["Separations", "Separations", "Separations"]);
  for (const run of document.querySelectorAll<HTMLButtonElement>(".notice-person button.notice-main")) {
    await act(async () => run.click());
  }
  assert.deepEqual(view.calls, [1, 2, 3].map(n => `open:${sampleId(n)}`));
});
