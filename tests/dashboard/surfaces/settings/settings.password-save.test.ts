// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { it, vi } from "vitest";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { ProtectedSettingsCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import type { AccountPage } from "../../../../src/dashboard/surfaces/settings/account/account-settings.js";
import { button, mountSettingsPage, overlayButton, settingsClient } from "./settings.editor-harness.js";

const unexpectedDetails: AccountPage["details"] = async () => { throw new Error("unexpected"); };

async function passwordSave(mode: "lost" | "applied", details = unexpectedDetails) {
  const { authority, rows } = await settingsClient([]);
  assert.equal(authority.protectedApply({ ucpathPassword: { clear: true } }).state, "applied");
  const revision = authority.credentials.read().revision;
  const counts = { writes: 0, reads: 0 };
  let available = true;
  const client = createDashboardClient({ baseUrl: "http://relay.story.test", fetchImpl: async (url, init) => {
    if (url.endsWith("/commands") && typeof init?.body === "string") {
      counts.writes++;
      available = false;
      const request = ProtectedSettingsCommandRequestSchema.parse(JSON.parse(init.body));
      if (mode === "lost") throw new TypeError("lost");
      return Response.json(authority.execute(request));
    }
    if (!url.endsWith("/settings/editable")) throw new Error("unexpected-settings-editor-request");
    if (counts.writes) counts.reads++;
    const doc = authority.read();
    return Response.json(available ? doc : { ...doc, protectedSettings: { state: "unknown", rows: doc.protectedSettings.rows, reason: "credential-store-unavailable" } });
  } });
  const page = await mountSettingsPage(client, "account", { accountPage: { values: {}, details } });
  assert.match(page.querySelector('[data-settings-path="protected.ucpathPassword"]')?.textContent ?? "", /Not set/u);
  const field = () => document.querySelector<HTMLInputElement>('input[name="ucpathPassword"]');
  await act(async () => button("Edit UCSD password").click());
  const input = field();
  assert.ok(input);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "synthetic-pencil-secret");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  assert.equal(window.dispatchEvent(new Event("beforeunload", { cancelable: true })), false);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () => overlayButton("Save").click());
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  return { authority, rows, page, field, counts, revision, restore: () => { available = true; } };
}

it.each(["lost", "applied"] as const)("holds a %s password save through unknown credentials and an ordinary row", async mode => {
  const { authority, rows, page, field, counts, restore, revision } = await passwordSave(mode);
  const notice = () => page.querySelector(".settings-save-problem")?.textContent;
  const password = () => page.querySelector('[data-settings-path="protected.ucpathPassword"]')?.textContent ?? "";
  const held = () => {
    assert.equal(notice(), "Could not confirm the save");
    assert.equal(button("Edit UCSD password").disabled, true);
    assert.equal(field() === null, true);
    assert.doesNotMatch(document.body.innerHTML, /synthetic-pencil-secret/u);
    assert.equal(window.dispatchEvent(new Event("beforeunload", { cancelable: true })), true);
    assert.equal(counts.writes, 1);
    if (mode === "lost") assert.equal(page.querySelector('[aria-label="Retry"]') === null, true);
  };
  held();
  assert.match(password(), /Unavailable/u);
  assert.equal(authority.credentials.read().revision, revision + (mode === "lost" ? 0 : 1));
  assert.equal(counts.reads, mode === "lost" ? 1 : 2);
  assert.equal(authority.apply({ "actor.label": { set: "Another label" } }).state, "applied");
  await act(async () => { rows.apply([{ model: "settings", key: "editable", value: { state: "available", value: authority.read() } }]); });
  held();
  restore();
  if (mode === "lost") {
    assert.match(password(), /Not set/u);
    await act(async () => button("Edit UCSD password").click());
    held();
    assert.equal(counts.reads, 1);
    return;
  }
  assert.match(password(), /••••••••/u);
  await act(async () => button("Retry").click());
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  assert.equal(counts.reads, 3);
  assert.equal(notice(), undefined);
  await act(async () => button("Edit UCSD password").click());
  assert.equal(field()?.value, "");
  assert.equal(counts.writes, 1);
});

it("offers Retry for an applied password save while the credential store stays unavailable", async () => {
  const { page, field, counts, restore } = await passwordSave("applied");
  const row = () => page.querySelector(".settings-save-problem") ?? assert.fail("missing save row");
  const password = () => page.querySelector('[data-settings-path="protected.ucpathPassword"]')?.textContent ?? "";
  const retry = async () => {
    await act(async () => button("Retry").click());
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  };
  for (const reads of [3, 4]) {
    const shown = row();
    await retry();
    assert.equal(counts.reads, reads);
    assert.equal(shown.isConnected, false, "each failed Retry is announced as a new row");
    assert.equal(page.querySelectorAll(".settings-save-problem").length, 1);
    assert.equal(row().textContent, "Could not confirm the save");
    assert.equal(button("Edit UCSD username").disabled, true);
    assert.equal(button("Edit UCSD password").disabled, true);
    assert.match(password(), /Unavailable/u);
    assert.doesNotMatch(document.body.innerHTML, /synthetic-pencil-secret/u);
  }
  restore();
  await retry();
  assert.equal(counts.reads, 5);
  assert.equal(page.querySelector(".settings-save-problem") === null, true);
  assert.match(password(), /••••••••/u);
  await act(async () => button("Edit UCSD password").click());
  assert.equal(field()?.value, "");
  assert.equal(counts.writes, 1);
});

it("keeps a lost password save above a timekeeper change that could not be confirmed", async () => {
  const { page, counts } = await passwordSave("lost", async () => ({ state: "refused", code: "PROFILE_DETAILS_CHANGE_UNKNOWN" }));
  const rows = () => [...page.querySelectorAll(".settings-save-problem")];
  const [held] = rows();
  assert.ok(held);
  assert.equal(rows().length, 1, "unavailable credentials add no second row to the hold");
  assert.equal(held.textContent, "Could not confirm the save");
  await act(async () => button("Edit timekeeper name").click());
  const input = document.querySelector<HTMLInputElement>('[role="dialog"] input');
  assert.ok(input);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "Synthetic Person");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => overlayButton("Save").click());
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  assert.deepEqual(rows().map(row => row.textContent), ["Could not confirm the credential save", "Could not confirm the settings save"]);
  assert.equal(rows()[0] === held, true);
  assert.equal(page.querySelector('[aria-label="Retry"]') === null, true);
  assert.equal(button("Edit UCSD password").disabled, true);
  assert.equal(counts.writes, 1);
});
