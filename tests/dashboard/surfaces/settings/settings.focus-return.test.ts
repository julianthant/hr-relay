// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useState } from "react";
import { it } from "vitest";
import { useSettingsFormFocus } from "../../../../src/dashboard/surfaces/settings/editor/settings-autosave-model.js";
import { mountReopenable, settingsClient, settingsPage } from "./settings.editor-harness.js";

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
