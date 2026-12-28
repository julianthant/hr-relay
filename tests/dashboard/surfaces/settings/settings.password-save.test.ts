// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { it, vi } from "vitest";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { ProtectedSettingsCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { button, mountSettingsPage, overlayButton, settingsClient } from "./settings.editor-harness.js";

async function passwordSave(mode: "lost" | "applied") {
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
  const page = await mountSettingsPage(client, "account", { accountPage: {
    values: {}, details: async () => { throw new Error("unexpected"); },
  } });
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
