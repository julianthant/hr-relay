// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { it, vi } from "vitest";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { DashboardAccessContext } from "../../../../../src/dashboard/state/client-context-model.js";
import { SettingsPage } from "../../../../../src/dashboard/surfaces/settings/settings.js";
import { ProtectedSettingsCommandRequestSchema } from "../../../../../src/rules/commands/commands.js";
import { syntheticSettingsAuthority } from "../../../../support/helpers/dashboard/settings-harness.js";
import { authorities, button, mountReopenable, overlayButton } from "../settings.editor-harness.js";

const username = "synthetic-deferred";
const visible = () => document.body.textContent?.includes(username) === true;
const advance = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

async function heldAccount() {
  const authority = await syntheticSettingsAuthority();
  authorities.push(authority);
  const initial = authority.credentials.read();
  const writes: string[][] = [];
  let reads = 0;
  const held = Promise.withResolvers<void>();
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    if (url.endsWith("/settings/editable")) {
      reads += 1;
      if (reads === 2) await held.promise;
      return Response.json(authority.read());
    }
    if (!url.endsWith("/commands") || typeof init?.body !== "string") throw new Error("Unexpected Account request");
    const request = ProtectedSettingsCommandRequestSchema.parse(JSON.parse(init.body));
    writes.push(Object.keys(request.payload.entries));
    return Response.json(authority.execute(request));
  } });
  let access: "installed" | "sample" | "unavailable" = "installed";
  let section = "account";
  const render = mountReopenable(client, () => createElement(DashboardAccessContext, { value: access },
    createElement(SettingsPage, {
      navigation: { section, onClose: () => undefined, onSection: () => undefined },
      profile: { actorId: "local-operator", profileName: "Synthetic Operator", descriptorFingerprint: "d".repeat(64),
        accountPage: { values: {}, details: async () => ({ state: "refused", code: "PROFILE_INITIALS_REFUSED" }) } },
    })));
  await render(true);
  await render(false);
  await render(true);
  assert.equal(reads, 2);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const change = async (next: "installed" | "unavailable" | "sample", page = "account") => {
    section = page;
    access = next;
    await render(true);
  };
  return { authority, initial, writes, release: held.resolve, render, change };
}

async function editUsername() {
  await act(async () => button("Edit UCSD username").click());
  const field = document.querySelector<HTMLInputElement>('[role="dialog"] input[name="ucpathUserId"]');
  assert.ok(field);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, username);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function deferredSave() {
  const h = await heldAccount();
  await editUsername();
  await act(async () => overlayButton("Save").click());
  assert.ok(visible());
  assert.equal(h.writes.length, 0);
  assert.ok(button("Edit UCSD username").disabled);
  return h;
}

it("keeps both Account pencils locked until one deferred username Save settles", async () => {
  const h = await deferredSave();
  const password = button("Edit UCSD password");
  assert.ok(password.disabled);
  await act(async () => password.click());
  assert.ok(!document.querySelector('[role="dialog"]'));
  assert.ok(![...document.querySelectorAll("button")].some(item => item.textContent === "Cancel"));
  assert.ok(visible());
  await act(async () => h.release());
  await advance(1199);
  assert.equal(h.writes.length, 0);
  await advance(1);
  assert.deepEqual(h.writes, [["ucpathUserId"]]);
  const stored = h.authority.credentials.read();
  assert.equal(stored.revision, h.initial.revision + 1);
  assert.ok(stored.entries.ucpathUserId?.value === username);
  assert.ok(stored.entries.ucpathPassword?.value === h.initial.entries.ucpathPassword?.value);
  assert.ok(visible());
  await act(async () => button("Edit UCSD password").click());
  assert.ok(document.querySelector('[role="dialog"] input[name="ucpathPassword"]'));
  await act(async () => overlayButton("Cancel").click());
  await advance(2400);
  assert.deepEqual(h.writes, [["ucpathUserId"]]);
});

it.each(["discard", "epoch", "sample", "unavailable"] as const)("drops the deferred Account Save on %s without exposure or replay", async loss => {
  const h = await deferredSave();
  if (loss === "discard") {
    await act(async () => button("Close settings").click());
    await act(async () => overlayButton("Discard changes").click());
  } else if (loss === "epoch") {
    await h.render(true, "2026-08-28T18:01:00.000Z");
  } else {
    await h.change("installed", "general");
    await h.change(loss, "general");
    await h.change("installed", "general");
  }
  assert.ok(!visible());
  await act(async () => h.release());
  await h.change("installed");
  await advance(2400);
  assert.ok(!visible());
  await act(async () => button("Edit UCSD username").click());
  const field = document.querySelector<HTMLInputElement>('[role="dialog"] input[name="ucpathUserId"]');
  assert.ok(field && field.value !== username);
  await act(async () => overlayButton("Cancel").click());
  assert.equal(h.writes.length, 0);
  assert.equal(h.authority.credentials.read().revision, h.initial.revision);
});

it("disposes an open Account pencil when its row leaves the editor", async () => {
  const h = await heldAccount();
  await editUsername();
  await h.change("installed", "general");
  assert.ok(!document.querySelector('[role="dialog"] input[name="ucpathUserId"]'));
  await h.change("installed");
  await act(async () => button("Edit UCSD username").click());
  const field = document.querySelector<HTMLInputElement>('[role="dialog"] input[name="ucpathUserId"]');
  assert.ok(field && field.value !== username);
  await act(async () => overlayButton("Cancel").click());
  await act(async () => h.release());
  await advance(2400);
  assert.equal(h.writes.length, 0);
  assert.equal(h.authority.credentials.read().revision, h.initial.revision);
});
