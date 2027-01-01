// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useMemo, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, it } from "vitest";
import { applyNotificationReads } from "../../../../src/dashboard/surfaces/notifications/notifications-view-model.js";
import { sampleInbox } from "../../../support/fixtures/dashboard/notifications-preview.js";
import { notificationsSample } from "../../../support/fixtures/dashboard/notifications-sample.js";
import type { NoticeNavigation } from "../../../../src/dashboard/state/inbox-control.js";
import { useNotificationRailModel } from "../../../../src/dashboard/surfaces/notifications/notification-rail-model.js";
import type { NotificationDestination, NotificationsState } from "../../../../src/dashboard/surfaces/notifications/notifications-view-model.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
let host: HTMLDivElement | undefined;
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  host?.remove();
  host = undefined;
  window.history.replaceState(null, "", "/");
});

const OPENS: NoticeNavigation = {
  signal: new AbortController().signal, navigate: (_target, opened) => opened(), current: () => true,
  ignored: () => undefined, opened: () => undefined, refused: message => assert.fail(message),
};

function Harness({ notifications, onOpenNotification }: {
  notifications: NotificationsState;
  onOpenNotification: (destination: NotificationDestination, opened: () => void, refused: (message: string) => void) => void;
}) {
  const [open, setOpen] = useState(false);
  const [reads, setReads] = useState<Readonly<Record<string, boolean>>>({});
  const served = useMemo(() => sampleInbox(applyNotificationReads(notifications, reads), notifications, setReads), [notifications, reads]);
  const model = useNotificationRailModel({ open, served, setOpen, onOpenNotification });
  const readMarks = model.state.state === "ready" ? Object.fromEntries(model.state.items.map(item => [item.id, item.read])) : {};
  const items = model.state.state === "ready" ? model.state.items : [];
  const completed = items.find(item => item.title === "Run completed");
  const verification = items.find(item => item.id === "sample-verification");
  const other = items.find(item => item !== completed && item.destination.kind === "run");
  return createElement("div", {
    "data-open": String(open), "data-refused": model.openError?.message ?? "", "data-unread": String(model.unread),
    "data-reads": JSON.stringify(readMarks),
  }, [
    createElement("button", { key: "read", onClick: () => { if (verification) served.open(verification, OPENS); } }, "Open verification"),
    createElement("button", { key: "unread", onClick: () => setReads(current => ({ ...current, "sample-completed": false })) }, "Completed again"),
    createElement("button", { key: "all", onClick: model.onReadAll }, "Read all"),
    createElement("button", { key: "panel", onClick: () => model.changeOpen(true) }, "Open panel"),
    createElement("button", { key: "close", onClick: () => model.changeOpen(false) }, "Close panel"),
    createElement("button", { key: "other", onClick: () => { if (other) model.onOpenItem(other); } }, "Open other run"),
    createElement("button", { key: "item", onClick: () => { if (completed) model.onOpenItem(completed); } }, "Open completed"),
  ]);
}

function mount(onOpenNotification: Parameters<typeof Harness>[0]["onOpenNotification"]): void {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(createElement(Harness, { notifications: notificationsSample("normal"), onOpenNotification })));
}
function model(): HTMLElement {
  const found = host?.firstElementChild;
  assert.ok(found instanceof HTMLElement);
  return found;
}
function button(label: string): HTMLButtonElement {
  const found = [...(host?.querySelectorAll("button") ?? [])].find(node => node.textContent === label);
  assert.ok(found instanceof HTMLButtonElement, `missing button ${label}`);
  return found;
}
function click(label: string): void { act(() => button(label).click()); }

describe("notification rail producer", () => {
  it("keeps read overlays, read-all, refusal and successful opening behavior", () => {
    let allowOpen = false;
    const destinations: NotificationDestination[] = [];
    mount((destination, opened, refused) => {
      destinations.push(destination);
      if (allowOpen) opened(); else refused("This notification is unavailable.");
    });
    assert.equal(model().dataset.unread, "3");
    click("Open verification");
    assert.equal(model().dataset.unread, "2");
    click("Read all");
    assert.equal(model().dataset.unread, "0");
    click("Completed again");
    assert.equal(model().dataset.unread, "1");
    click("Open panel");
    click("Open completed");
    assert.deepEqual(destinations[0], { kind: "run", runId: "00000000-0003-4000-8000-000000000003", day: "2026-08-03" });
    assert.equal(model().dataset.refused, "Could not open this notification. This notification is unavailable.");
    assert.equal(model().dataset.open, "true");
    assert.equal(model().dataset.unread, "1");
    click("Close panel");
    click("Open panel");
    assert.equal(model().dataset.refused, "");
    allowOpen = true;
    click("Open completed");
    assert.equal(model().dataset.open, "false", "opening an item closes the list");
    assert.equal(model().dataset.unread, "0");
    assert.equal(model().dataset.reads?.includes('"sample-completed":true'), true);
  });
  it("keeps a superseded sample row from replacing the current refusal or changing unread state", () => {
    const finish: (() => void)[] = [];
    mount((_destination, opened, refused) => {
      finish.push(finish.length === 0 ? opened : () => refused("This sample run is unavailable."));
    });
    click("Open panel");
    click("Open completed");
    click("Open other run");
    act(() => finish[1]());
    act(() => finish[0]());
    assert.equal(model().dataset.refused, "Could not open this notification. This sample run is unavailable.");
    assert.equal(model().dataset.open, "true");
    assert.equal(model().dataset.unread, "3");
  });
});
