// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useState } from "react";
import { afterEach, it, onTestFinished, vi } from "vitest";
import { useSettingsFormFocus } from "../../../../src/dashboard/surfaces/settings/editor/settings-autosave-model.js";
import type { RunStartDialogProps } from "../../../../src/dashboard/surfaces/run-start/run-start-dialog-model.js";
import { parseRoute } from "../../../../src/dashboard/app/navigation/url-state.js";
import { active, dashboardServer, start } from "../../app/startup/startup-harness.js";
import { DOCUMENT, JOB_END_DATE, mountReopenable, settingsClient, settingsPage } from "./settings.editor-harness.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["body", "another control", "removed field"])("respects focus on unlock after disabling a Settings field: %s", async destination => {
  const { client } = await settingsClient([]);
  let locked = false;
  function Form() {
    const ref = useSettingsFormFocus<HTMLFormElement>(locked, () => undefined);
    return createElement("form", { ref },
      locked && destination === "removed field" ? null : createElement("input", { disabled: locked }),
      createElement("button", { type: "button" }, "Cancel"));
  }
  const render = mountReopenable(client, () => createElement(Form));
  await render(true);
  const field = document.querySelector("form input");
  const cancel = document.querySelector("form button");
  assert.ok(field instanceof HTMLInputElement);
  assert.ok(cancel instanceof HTMLButtonElement);
  field.focus();
  assert.ok(document.activeElement === field);
  field.disabled = true;
  field.blur();
  assert.ok(document.activeElement === document.body);
  locked = true;
  await render(true);
  if (destination === "another control") cancel.focus();
  if (destination === "removed field") assert.equal(field.isConnected, false);
  locked = false;
  await render(true);
  const expected = destination === "another control" ? cancel : document.body;
  assert.ok(document.activeElement === (destination === "body" ? field : expected));
});

it("restores separate scroll positions when switching between General and Account", async () => {
  const { client } = await settingsClient([]);
  function Screen() {
    const [section, onSection] = useState("general");
    return settingsPage(section, { onSection });
  }
  const render = mountReopenable(client, () => createElement(Screen));
  await render(true);
  const content = document.getElementById("dashboard-settings-content") ?? assert.fail("Missing Settings content");
  function scrollTo(position: number) {
    content.scrollTop = position;
    content.dispatchEvent(new Event("scroll"));
  }
  async function visit(section: string, position: number) {
    const link = document.querySelector<HTMLAnchorElement>(`nav[aria-label="Settings sections"] a[href="?settings=${section}"]`);
    assert.ok(link);
    await act(async () => link.click());
    assert.ok(document.getElementById("dashboard-settings-content") === content);
    assert.equal(content.scrollTop, position);
  }
  scrollTo(135);
  await visit("account", 0);
  scrollTo(72);
  await visit("general", 135);
  scrollTo(211);
  await visit("account", 72);
  await visit("general", 211);
});

vi.mock("../../../../src/dashboard/surfaces/run-start/run-launch.js", () => ({
  RunLaunchHost({ settingsFix, hidden }: Pick<RunStartDialogProps, "settingsFix" | "hidden">) {
    if (hidden || !settingsFix) return null;
    return createElement("button", { id: "run-settings", onClick: () => settingsFix.open("general") }, "Open Settings");
  },
}));

async function openSettings(fromRun: boolean) {
  const app = await start({
    "/api/v1/profile/state": () => Response.json(active),
    "/api/v1/settings/editable": () => Response.json(DOCUMENT),
  }, dashboardServer(), fromRun ? "/?start=1" : "/");
  onTestFinished(() => app.stop());
  const trigger = await vi.waitFor(() => {
    const button = document.getElementById(fromRun ? "run-settings" : "settings-gear");
    assert.ok(button);
    return button;
  });
  await act(async () => { trigger.focus(); trigger.click(); });
  await vi.waitFor(() => {
    const content = document.getElementById("dashboard-settings-content");
    assert.ok(content && content.closest("[hidden], [inert]") === null);
    if (fromRun) assert.ok(document.activeElement === content);
    else assert.ok(document.activeElement !== content);
    const route = parseRoute(window.location.search);
    assert.equal(route.settingsFrom, fromRun ? "run" : undefined);
    assert.equal(route.settingsTarget, undefined);
  });
}

it.each([true, false])("lands every search visit and keeps each section's place, opened from Start without a target = %s", async backToRun => {
  const arrivals: (string | null)[] = [];
  const pane = () => document.getElementById("dashboard-settings-content") ?? assert.fail("Missing Settings content");
  const scrollPane = (top: number) => {
    pane().scrollTop = top;
    pane().dispatchEvent(new Event("scroll"));
  };
  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: true }));
  vi.spyOn(Element.prototype, "getClientRects").mockReturnValue(Object.assign([new DOMRect(0, 0, 10, 10)], { item: () => null }));
  const original = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
  onTestFinished(() => {
    if (original) Object.defineProperty(Element.prototype, "scrollIntoView", original);
    else Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  });
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value(this: Element) {
    if (!this.closest("#dashboard-settings-content")) return;
    arrivals.push(this.getAttribute("data-settings-path"));
    scrollPane(300);
  } });
  async function search(query: string) {
    const field = document.querySelector<HTMLInputElement>('input[aria-label="Search settings"]');
    assert.ok(field);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, query);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  }
  async function searchJobEndDate(visits: number) {
    await search("Job end date");
    await vi.waitFor(() => assert.equal(arrivals.length, visits));
    assert.equal(arrivals.at(-1), JOB_END_DATE);
    assert.ok(document.activeElement === pane().querySelector(`[data-settings-path="${JOB_END_DATE}"]`));
    assert.equal(pane().scrollTop, 300);
  }
  await openSettings(backToRun);
  assert.equal(pane().scrollTop, 0);
  scrollPane(135);
  await search("Account");
  assert.equal(pane().scrollTop, 0);
  scrollPane(72);
  await search("General");
  assert.equal(pane().scrollTop, 135);
  await searchJobEndDate(1);
  scrollPane(211);
  await searchJobEndDate(2);
  await search("Account");
  assert.equal(pane().scrollTop, 72);
  await search("General");
  assert.equal(pane().scrollTop, 300);
  assert.equal(arrivals.length, 2);
});
