// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, type ReactElement } from "react";
import { it, vi } from "vitest";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { DashboardAccessContext } from "../../../../../src/dashboard/state/client-context-model.js";
import type { ProfileDetailsChangeResult } from "../../../../../src/dashboard/surfaces/settings/account/account-settings.js";
import { useEditableSettings } from "../../../../../src/dashboard/surfaces/settings/editor/settings-editor-model.js";
import { ProtectedPencilRow } from "../../../../../src/dashboard/surfaces/settings/providers/protected-pencil-row.js";
import { ProtectedSettingField } from "../../../../../src/dashboard/surfaces/settings/providers/settings-protected-field.js";
import { SettingsPage } from "../../../../../src/dashboard/surfaces/settings/settings.js";
import { ProtectedSettingsCommandRequestSchema } from "../../../../../src/rules/commands/commands.js";
import { syntheticSettingsAuthority } from "../../../../support/helpers/dashboard/settings-harness.js";
import { authorities, button, mountReopenable, overlayButton } from "../settings.editor-harness.js";

const username = "synthetic-deferred";
const visible = () => document.body.textContent?.includes(username) === true;
const advance = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

function SharedCredentials() {
  const editor = useEditableSettings({ actorId: "local-operator", descriptorFingerprint: "d".repeat(64) });
  return createElement("div", null,
    createElement(ProtectedSettingField, { editor, name: "ucpathUserId" }),
    createElement(ProtectedPencilRow, { editor, name: "ucpathPassword", label: "UCSD password" }));
}

async function heldAccount(conflict = false, page?: ReactElement) {
  const authority = await syntheticSettingsAuthority();
  authorities.push(authority);
  const initial = authority.credentials.read();
  const writes: string[][] = [];
  let reads = 0;
  let attempts = 0;
  const ids: string[] = [];
  const held = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    if (url.endsWith("/settings/editable")) {
      reads += 1;
      if (reads === 2) await held.promise;
      return Response.json(authority.read());
    }
    attempts += 1;
    if (!url.endsWith("/commands") || typeof init?.body !== "string") throw new Error("Unexpected Account request");
    const request = ProtectedSettingsCommandRequestSchema.parse(JSON.parse(init.body));
    ids.push(request.commandId);
    writes.push(Object.keys(request.payload.entries));
    const result = authority.execute(request);
    if (!conflict) await reply.promise;
    return Response.json(result, { status: result.state === "conflict" ? 409 : 200 });
  } });
  let access: "installed" | "unavailable" = "installed";
  const render = mountReopenable(client, () => createElement(DashboardAccessContext, { value: access },
    page ?? createElement(SettingsPage, {
      navigation: { section: "account", onClose: () => undefined, onSection: () => undefined },
      profile: { actorId: "local-operator", profileName: "Synthetic Operator", descriptorFingerprint: "d".repeat(64),
        accountPage: { values: {}, details: async () => ({ state: "refused", code: "PROFILE_INITIALS_REFUSED" } satisfies ProfileDetailsChangeResult) } },
    })));
  await render(true);
  if (conflict) {
    assert.equal(authority.protectedApply({ sharepointOnboardingRosterUrl: { set: "https://example.test/competing" } }).state, "applied");
  } else {
    await render(false);
    await render(true);
    assert.equal(reads, 2);
  }
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const change = async (next: "installed" | "unavailable") => {
    access = next;
    await render(true);
  };
  const journal = (index: number) => {
    const id = ids[index];
    assert.ok(id);
    const { commands, commandAudits } = authority.database.authority;
    const request = commands.getSettingsHistory(id);
    const audit = commandAudits.findSettingsHistory(id);
    if (!request && !audit) return undefined;
    assert.ok(request?.type === "apply-protected-settings");
    assert.ok(audit && audit.request.commandId === id && audit.result.commandId === id);
    assert.deepEqual(audit.request, request);
    return audit.result.state;
  };
  return { authority, initial, writes, journal, settle: reply.resolve, attempts: () => attempts, reads: () => reads, release: held.resolve, change };
}

async function typeCredential(selector: string, value: string) {
  const field = document.querySelector<HTMLInputElement>(selector);
  assert.ok(field);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  assert.ok(field.value === value);
}

async function editUsername() {
  await act(async () => button("Edit UCSD username").click());
  await typeCredential('[role="dialog"] input[name="ucpathUserId"]', username);
}

async function deferredSave() {
  const h = await heldAccount();
  await editUsername();
  await act(async () => overlayButton("Save").click());
  assert.ok(visible());
  assert.equal(h.attempts(), 0);
  assert.equal(h.writes.length, 0);
  assert.ok(button("Edit UCSD username").disabled);
  return h;
}

it("holds username autosave across a refresh while the password pencil is open and resumes it on Cancel", async () => {
  const h = await heldAccount(false, createElement(SharedCredentials));
  await typeCredential('input[name="ucpathUserId"]', username);
  await act(async () => button("Edit UCSD password").click());
  await act(async () => h.release());
  await advance(1200);
  assert.equal(h.attempts(), 0);
  await typeCredential('[role="dialog"] input[name="ucpathPassword"]', "synthetic-canceled");
  assert.ok(!overlayButton("Save").disabled);
  await advance(1200);
  assert.equal(h.attempts(), 0);
  await act(async () => overlayButton("Cancel").click());
  assert.ok(document.querySelector('[role="dialog"]') === null);
  await advance(1199);
  assert.equal(h.attempts(), 0);
  await advance(1);
  assert.equal(h.attempts(), 1);
  assert.deepEqual(h.writes, [["ucpathUserId"]]);
  assert.equal(h.journal(0), "applied");
  await act(async () => h.settle());
  const stored = h.authority.credentials.read();
  assert.ok(stored.entries.ucpathUserId?.value === username);
  assert.ok(stored.entries.ucpathPassword?.value === h.initial.entries.ucpathPassword?.value);
  await advance(2400);
  assert.equal(h.attempts(), 1);
});

it("clears the open username draft when installed access is lost during a refresh", async () => {
  const h = await heldAccount();
  await editUsername();
  assert.ok(!overlayButton("Save").disabled);
  await h.change("unavailable");
  assert.ok(document.querySelector('[role="dialog"]') === null);
  assert.ok(button("Edit UCSD username").disabled);
  await act(async () => h.release());
  await h.change("installed");
  await advance(2400);
  assert.ok(document.querySelector('[role="dialog"]') === null);
  assert.ok(!visible());
  await act(async () => button("Edit UCSD username").click());
  const field = document.querySelector<HTMLInputElement>('[role="dialog"] input[name="ucpathUserId"]');
  assert.ok(field && field.value === (h.initial.entries.ucpathUserId?.value ?? ""));
  assert.ok(overlayButton("Save").disabled);
  await act(async () => overlayButton("Cancel").click());
  assert.equal(h.attempts(), 0);
  assert.deepEqual(h.writes, []);
  assert.equal(h.authority.credentials.read().revision, h.initial.revision);
});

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
  assert.equal(h.attempts(), 0);
  assert.equal(h.writes.length, 0);
  await advance(1);
  assert.equal(h.attempts(), 1);
  assert.deepEqual(h.writes, [["ucpathUserId"]]);
  assert.equal(h.journal(0), "applied");
  await h.change("unavailable");
  assert.ok(!visible());
  await h.change("installed");
  assert.ok(!visible());
  assert.ok(button("Edit UCSD username").disabled);
  assert.ok(button("Edit UCSD password").disabled);
  await act(async () => h.settle());
  const stored = h.authority.credentials.read();
  assert.equal(stored.revision, h.initial.revision + 1);
  assert.ok(stored.entries.ucpathUserId?.value === username);
  assert.ok(stored.entries.ucpathPassword?.value === h.initial.entries.ucpathPassword?.value);
  assert.ok(visible());
  await act(async () => button("Edit UCSD password").click());
  assert.ok(document.querySelector('[role="dialog"] input[name="ucpathPassword"]'));
  await act(async () => overlayButton("Cancel").click());
  await advance(2400);
  assert.equal(h.attempts(), 1);
  assert.deepEqual(h.writes, [["ucpathUserId"]]);
});

it("drops the deferred Account Save on Discard without exposure or replay", async () => {
  const h = await deferredSave();
  await act(async () => button("Back to app, Close settings").click());
  await act(async () => overlayButton("Discard changes").click());
  assert.ok(!visible());
  await act(async () => h.release());
  await advance(2400);
  assert.ok(!visible());
  await act(async () => button("Edit UCSD username").click());
  const field = document.querySelector<HTMLInputElement>('[role="dialog"] input[name="ucpathUserId"]');
  assert.ok(field && field.value !== username);
  await act(async () => overlayButton("Cancel").click());
  assert.equal(h.attempts(), 0);
  assert.equal(h.writes.length, 0);
  assert.equal(h.authority.credentials.read().revision, h.initial.revision);
});

it("settles one deliberate Account re-save during a held conflict refresh and unlocks both pencils", async () => {
  const h = await heldAccount(true);
  await editUsername();
  await act(async () => overlayButton("Save").click());
  assert.equal(h.journal(0), undefined);
  assert.ok(document.body.textContent?.includes("Credentials changed. Your draft is kept."));
  assert.equal(h.reads(), 2);
  await advance(2400);
  assert.equal(h.attempts(), 1);
  await act(async () => button("Edit UCSD username").click());
  const field = document.querySelector<HTMLInputElement>('[role="dialog"] input[name="ucpathUserId"]');
  assert.ok(field && field.value === username);
  await act(async () => overlayButton("Save").click());
  assert.ok(button("Edit UCSD username").disabled);
  assert.ok(button("Edit UCSD password").disabled);
  await act(async () => h.release());
  await advance(1199);
  assert.equal(h.attempts(), 1);
  await advance(1);
  assert.equal(h.attempts(), 2);
  assert.deepEqual(h.writes, [["ucpathUserId"], ["ucpathUserId"]]);
  assert.equal(h.journal(1), "applied");
  const stored = h.authority.credentials.read();
  assert.equal(stored.revision, h.initial.revision + 2);
  assert.ok(stored.entries.ucpathUserId?.value === username);
  assert.ok(stored.entries.ucpathPassword?.value === h.initial.entries.ucpathPassword?.value);
  assert.ok(visible());
  assert.ok(!button("Edit UCSD username").disabled);
  assert.ok(!button("Edit UCSD password").disabled);
  await advance(2400);
  assert.equal(h.attempts(), 2);
});
