// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach,describe,it,vi } from "vitest";
import { CommandExecutor } from "../../../../src/dashboard/app/commands/command-executor.js";
import { ProtectedSettingsNameSchema } from "../../../../src/models/config/protected-settings.js";
import { ProtectedSettingsCommandRequestSchema,SettingsCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { mountSettingsHarness,settingsAction,syntheticSettingsAuthority } from "../../../support/helpers/dashboard/settings-harness.js";
import { createDashboardClient, type DashboardClient } from "../../../../src/dashboard/client/index.js";
import { button, host, mountReopenable } from "./settings.editor-harness.js";
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function setup() { const authority = await syntheticSettingsAuthority(); cleanups.push(authority.close); const mounted = await mountSettingsHarness(authority, "protected-store"); cleanups.push(mounted.close); return { ...mounted, authority }; }
function captureExecutor() {
  const execute = vi.spyOn(CommandExecutor.prototype, "execute");
  cleanups.push(() => { execute.mockRestore(); });
  return () => {
    const executor = execute.mock.contexts[0];
    assert.ok(executor instanceof CommandExecutor);
    return executor;
  };
}
function savedText(host: HTMLElement): string {
  const copy = host.cloneNode(true) as HTMLElement;
  copy.querySelectorAll("input").forEach(input => input.remove());
  return copy.outerHTML;
}
describe("independent protected Settings surface", () => {
  it.each(["close", "hide"])("drops refused protected edits after Settings returns from %s", async exit => {
    const h = await setup();
    const revision = h.authority.credentials.read().revision;
    const editor = () => h.controller().protectedEditor;
    const field = (name: string) => h.host.querySelector<HTMLInputElement>(`input[name="${name}"]`) ?? assert.fail("missing protected field");
    const username = field("ucpathUserId").value;
    h.ports.execute = input => ({
      state: "rejected", commandId: ProtectedSettingsCommandRequestSchema.parse(input).commandId, code: "not-editable", message: "Cannot save",
    });
    for (const name of ["ucpathUserId", "ucpathPassword"] as const) {
      await settingsAction(() => editor().update(name, "synthetic-edit", true));
      await settingsAction(() => editor().submit(name));
      assert.equal(editor().save.state, "refused");
      assert.ok(field(name).value === "synthetic-edit");
    }
    assert.equal(editor().dirtyCount, 2);
    if (exit === "close") {
      await h.render("protected-store", false);
      await h.render("protected-store");
    } else {
      const visibility = vi.spyOn(document, "visibilityState", "get");
      try {
        for (const state of ["hidden", "visible"] as const) {
          visibility.mockReturnValue(state);
          await settingsAction(() => document.dispatchEvent(new Event("visibilitychange")));
        }
      } finally {
        visibility.mockRestore();
      }
    }
    assert.equal(editor().dirtyCount, 0);
    assert.ok(field("ucpathPassword").value === "");
    assert.ok(field("ucpathUserId").value === username);
    assert.equal(h.commands.length, 2);
    assert.equal(h.authority.credentials.read().revision, revision);
  });
  it("validates and saves UCPath and roster credentials without exposing the password", async () => {
    const h = await setup(); const ordinary = h.authority.read();
    const before = h.authority.credentials.read();
    assert.equal(h.host.querySelectorAll('input[type="password"]').length, 1);
    assert.doesNotMatch(h.host.textContent ?? "", /SharePoint onboarding roster URL/u);
    const username = h.host.querySelector<HTMLInputElement>('input[name="ucpathUserId"]');
    const password = h.host.querySelector<HTMLInputElement>('input[name="ucpathPassword"]');
    assert.equal(username?.autocomplete, "section-ucpath username");
    assert.equal(password?.autocomplete, "section-ucpath new-password");
    assert.ok(password?.closest("form"));
    assert.ok([...h.host.querySelectorAll<HTMLInputElement>("input")].every(input => input.name));
    const values = { ucpathUserId: "synthetic-user-sentinel", ucpathPassword: "synthetic-password-sentinel", sharepointOnboardingRosterUrl: "https://example.test/synthetic-url-sentinel" };
    for (const name of ProtectedSettingsNameSchema.options) {
      await settingsAction(() => h.controller().protectedEditor.update(name, "")); assert.ok(h.controller().protectedEditor.errors[name]);
      await settingsAction(() => h.controller().protectedEditor.update(name, values[name])); assert.equal(h.controller().protectedEditor.errors[name], undefined);
    }
    assert.doesNotMatch(savedText(h.host), /synthetic-(?:password|url|sentinel)/u);
    await settingsAction(() => h.controller().protectedEditor.submit());
    assert.equal(h.controller().protectedEditor.save.state, "applied"); assert.equal(h.controller().protectedEditor.dirtyCount, 0);
    const applied = h.authority.credentials.read();
    assert.equal(applied.revision, before.revision + 1);
    assert.equal(applied.entries.sharepointOnboardingRosterUrl?.value, values.sharepointOnboardingRosterUrl);
    assert.equal(applied.entries.ucpathUserId?.value, values.ucpathUserId);
    assert.equal(applied.entries.ucpathPassword?.value, values.ucpathPassword);
    const after = h.authority.read(); assert.equal(after.revision, ordinary.revision); assert.deepEqual(after.sections, ordinary.sections);
    const request = ProtectedSettingsCommandRequestSchema.parse(h.commands[0]);
    const history = h.authority.database.authority.commands.getSettingsHistory(request.commandId);
    const audit = h.authority.database.authority.commandAudits.findSettingsHistory(request.commandId);
    assert.doesNotMatch(JSON.stringify({ history, audit }), /synthetic-(?:user|password|timekeeper|url|sentinel)/u);
    assert.doesNotMatch(savedText(h.host), /synthetic-password-sentinel/u);
    assert.doesNotMatch(h.host.textContent ?? "", /show password|reveal|restart required/iu);
    const cleared = h.authority.protectedApply({ ucpathUserId: { clear: true }, ucpathPassword: { clear: true } }, applied.revision);
    assert.equal(cleared.state, "applied");
    const saved = h.authority.credentials.read();
    assert.equal(saved.revision, before.revision + 2);
    assert.equal(saved.entries.ucpathUserId, undefined);
    assert.equal(saved.entries.ucpathPassword, undefined);
  });
  it("ordinary and credential drafts, revisions and outcomes are independent; Clear is explicit", async () => {
    const h = await setup(); const credentialRevision = h.authority.credentials.read().revision;
    await settingsAction(() => h.controller().update("actor.label", "Ordinary draft"));
    await settingsAction(() => h.controller().protectedEditor.update("sharepointOnboardingRosterUrl", "https://example.test/synthetic-separate-sentinel"));
    await settingsAction(() => h.controller().protectedEditor.submit());
    assert.equal(h.controller().dirtyCount, 1); assert.equal(h.authority.read().revision, 1);
    await settingsAction(() => h.controller().protectedEditor.clear("sharepointOnboardingRosterUrl"));
    await settingsAction(() => h.controller().submit());
    assert.equal(h.controller().protectedEditor.dirtyCount, 1); assert.equal(h.authority.credentials.read().revision, credentialRevision + 1);
    await settingsAction(() => h.controller().protectedEditor.submit());
    const clear = ProtectedSettingsCommandRequestSchema.parse(h.commands[2]); assert.deepEqual(clear.payload.entries, { sharepointOnboardingRosterUrl: { clear: true } });
    assert.equal(h.authority.credentials.read().entries.sharepointOnboardingRosterUrl, undefined); assert.equal(h.authority.read().revision, 2);
    assert.equal(SettingsCommandRequestSchema.parse(h.commands[1]).target.expectedRevision, 1);
  });
  it("refreshes protected conflict presence while retaining the draft for deliberate resubmission", async () => {
    const h = await setup(); const credentialRevision = h.authority.credentials.read().revision;
    await settingsAction(() => h.controller().protectedEditor.update("sharepointOnboardingRosterUrl", "https://example.test/retained-secret-sentinel"));
    assert.equal(h.authority.protectedApply({ sharepointOnboardingRosterUrl: { set: "https://example.test/competing-name-sentinel" } }).state, "applied");
    const before = structuredClone(h.controller().protectedEditor.draft);
    await settingsAction(() => h.controller().protectedEditor.submit());
    assert.equal(h.controller().protectedEditor.save.state, "conflict"); assert.deepEqual(h.controller().protectedEditor.draft, before); assert.equal(h.commands.length, 1);
    assert.doesNotMatch(h.host.textContent ?? "", /Credentials changed|Retry edit/u);
    const current = h.controller().editor;
    assert.equal(current.state, "loaded");
    if (current.state !== "loaded" || current.document.protectedSettings.state !== "available") throw new Error("protected-conflict-readback-unavailable");
    assert.equal(current.document.protectedSettings.readback.revision, credentialRevision + 1);
    assert.equal(current.document.protectedSettings.entries.sharepointOnboardingRosterUrl?.value, "https://example.test/competing-name-sentinel");
    await settingsAction(() => h.controller().protectedEditor.submit());
    assert.equal(ProtectedSettingsCommandRequestSchema.parse(h.commands[1]).target.expectedRevision, credentialRevision + 1);
    assert.equal(h.controller().protectedEditor.save.state, "applied");
  });
  it("drops only submitted input when a later write supersedes the receipt and keeps the hold through section changes and Discard", async () => {
    const h = await setup();
    const editor = () => h.controller().protectedEditor;
    const revision = h.authority.credentials.read().revision;
    const getExecutor = captureExecutor();
    h.ports.execute = input => {
      const result = h.authority.execute(input);
      assert.equal(result.state, "applied");
      assert.equal(h.authority.protectedApply({ ucpathUserId: { set: "synthetic-later" } }).state, "applied");
      return result;
    };
    await settingsAction(() => {
      editor().update("ucpathPassword", "synthetic-unsent", true);
      editor().update("ucpathUserId", "synthetic-submitted");
    });
    await settingsAction(() => editor().submit());
    const held = (draft: ReturnType<typeof editor>["draft"]) => {
      assert.deepEqual(editor().draft, draft);
      assert.equal(editor().locked, true);
      assert.equal(editor().save.state, "unconfirmed");
      assert.equal(editor().verification?.retry, undefined);
      const field = h.host.querySelector<HTMLInputElement>('input[name="ucpathUserId"]');
      assert.equal(field?.value, "synthetic-later");
      assert.equal(field?.disabled, true);
      assert.equal(h.commands.length, 1);
    };
    await vi.waitFor(async () => {
      await settingsAction(() => undefined);
      held({ ucpathPassword: { kind: "set", raw: "synthetic-unsent", explicit: true } });
    }, { timeout: 5000, interval: 50 });
    const executor = getExecutor();
    const attempt = executor.retainedAttempts()[0];
    const reply = attempt?.outcome?.reply;
    assert.ok(attempt && attempt.outcome?.kind === "uncertain");
    assert.ok(reply && "state" in reply && reply.state === "applied" && reply.commandId === attempt.request.commandId);
    assert.equal(executor.resolve(attempt.request.commandId, true, attempt.scope, h.authority.read()), undefined);
    await h.render("keyboard");
    await h.render("protected-store");
    await settingsAction(() => editor().submit("ucpathPassword"));
    held({ ucpathPassword: { kind: "set", raw: "synthetic-unsent", explicit: true } });
    await settingsAction(() => editor().discard());
    held({});
    assert.deepEqual(ProtectedSettingsCommandRequestSchema.parse(h.commands[0]).payload.entries, { ucpathUserId: { set: "synthetic-submitted" } });
    assert.equal(h.authority.credentials.read().revision, revision + 2);
    assert.equal(executor.retainedAttempts()[0]?.outcome?.reply, reply);
  });
  const unresolved = ["lost-response", "pending-reply", "intervening-writer", "foreign-result", "legacy-readback"] as const;
  it.each(unresolved)("requires exact protected evidence without resending after %s", checkEvidence);
  it("retains the applied receipt after a failed first readback", () => checkEvidence("failed-readback"));

  async function checkEvidence(failure: typeof unresolved[number] | "failed-readback") {
    const h = await setup();
    const getExecutor = captureExecutor();
    const editor = () => h.controller().protectedEditor;
    let reads = 0;
    h.ports.read = () => {
      reads++;
      if (failure === "failed-readback" && reads === 1) throw new Error("raw-secret-server-sentinel");
      return h.authority.read();
    };
    h.ports.execute = input => {
      const result = h.authority.execute(input);
      const request = ProtectedSettingsCommandRequestSchema.parse(input);
      if (failure === "lost-response") throw new Error("raw-secret-server-sentinel");
      if (failure === "pending-reply") return { state: "pending", commandId: request.commandId };
      if (failure === "intervening-writer") h.authority.protectedApply({ sharepointOnboardingRosterUrl: { set: "https://example.test/later-secret-sentinel" } });
      if (failure === "foreign-result") return { ...result, commandId: "00000000-0000-4000-8000-000000000099" };
      if (failure === "legacy-readback" && "entries" in result) return { ...result, entries: {
        ...result.entries, personLookupCanaryEid: { present: false }, separationsKualiFinalizationCanaryDocumentNumber: { present: false },
      } };
      return result;
    };
    await settingsAction(() => h.controller().protectedEditor.update("sharepointOnboardingRosterUrl", "https://example.test/draft-secret-sentinel"));
    await settingsAction(() => h.controller().protectedEditor.submit());
    h.ports.execute = h.authority.execute;
    const proven = failure === "failed-readback";
    await vi.waitFor(async () => {
      await settingsAction(() => undefined);
      assert.ok(reads >= (proven || failure === "intervening-writer" ? 2 : 1));
      assert.equal(editor().locked, !proven);
      assert.equal(editor().save.state, proven ? "idle" : "unconfirmed");
      assert.equal(editor().verification?.retry, undefined);
    }, { timeout: 5000, interval: 50 });
    const executor = getExecutor();
    const attempt = executor.retainedAttempts()[0];
    assert.ok(attempt);
    assert.equal(attempt.outcome?.kind, proven ? "confirmed" : "uncertain");
    if (proven || failure === "intervening-writer") {
      const reply = attempt.outcome?.reply;
      assert.ok(reply && "state" in reply && reply.state === "applied" && reply.commandId === attempt.request.commandId);
    }
    if (!proven) assert.equal(executor.resolve(attempt.request.commandId, true, attempt.scope), undefined);
    const draft = structuredClone(editor().draft);
    assert.equal(editor().dirtyCount, 0);
    assert.equal(h.commands.length, 1, "an unknown outcome is read back, never resent");
    assert.deepEqual(h.problems, []);
    assert.deepEqual(h.notices, [], "a save found by reading back shows no message");
    assert.doesNotMatch(savedText(h.host), /raw-secret-server-sentinel|unconfirmed|Retry exact attempt/u);
    await settingsAction(() => editor().update("sharepointOnboardingRosterUrl", "https://example.test/next-secret-sentinel"));
    await settingsAction(() => editor().submit());
    assert.equal(h.commands.length, proven ? 2 : 1);
    if (proven) assert.equal(editor().save.state, "applied");
    else {
      assert.deepEqual(editor().draft, draft);
      assert.equal(editor().locked, true);
      assert.equal(editor().save.state, "unconfirmed");
      assert.equal(editor().verification?.retry, undefined);
    }
  }
  it("recovers definitive write-id reuse with new identity and the unchanged draft", async () => {
    const h = await setup(); const credentialRevision = h.authority.credentials.read().revision;
    h.ports.execute = input => ({ state: "rejected", commandId: ProtectedSettingsCommandRequestSchema.parse(input).commandId, code: "write-id-reused", message: "raw-secret-sentinel" });
    await settingsAction(() => h.controller().protectedEditor.update("sharepointOnboardingRosterUrl", "https://example.test/retained-value-sentinel")); await settingsAction(() => h.controller().protectedEditor.submit());
    assert.equal(h.controller().protectedEditor.save.state, "refused"); assert.equal(h.authority.credentials.read().revision, credentialRevision);
    h.ports.execute = h.authority.execute;
    await settingsAction(() => h.controller().protectedEditor.submit());
    const first = ProtectedSettingsCommandRequestSchema.parse(h.commands[0]); const second = ProtectedSettingsCommandRequestSchema.parse(h.commands[1]);
    assert.notEqual(first.commandId, second.commandId); assert.notEqual(first.payload.writeId, second.payload.writeId); assert.deepEqual(first.payload.entries, second.payload.entries);
    assert.equal(h.controller().protectedEditor.save.state, "applied");
    assert.equal(h.authority.credentials.read().revision, credentialRevision + 1);
  });
  it("distinguishes a typed request refusal before effect from an unknown transport failure", async () => {
    const h = await setup(); const credentialRevision = h.authority.credentials.read().revision;
    h.ports.response = () => new Response(JSON.stringify({ state: "error", code: "OPERATOR_MUTATION_ORIGIN_REFUSED", message: "raw-secret-sentinel", retryable: false }), { status: 403 });
    await settingsAction(() => h.controller().protectedEditor.update("sharepointOnboardingRosterUrl", "https://example.test/retained-secret-sentinel"));
    await settingsAction(() => h.controller().protectedEditor.submit());
    assert.equal(h.controller().protectedEditor.save.state, "refused");
    assert.equal(h.authority.credentials.read().revision, credentialRevision);
    assert.equal(h.controller().protectedEditor.dirtyCount, 1);
    assert.doesNotMatch(savedText(h.host), /secret-sentinel/u);
    h.ports.response = () => undefined;
    await settingsAction(() => h.controller().protectedEditor.submit());
    assert.equal(h.controller().protectedEditor.save.state, "applied");
    assert.equal(h.authority.credentials.read().revision, credentialRevision + 1);
  });
  it("keeps unavailable store as unknown with disabled inputs, never as missing", async () => {
    const h = await setup(); const document = h.authority.read();
    document.protectedSettings = { state: "unknown", rows: document.protectedSettings.rows, reason: "credential-store-unavailable" };
    h.ports.read = () => document; await settingsAction(() => h.controller().reload());
    assert.match(h.host.textContent ?? "", /Credentials unavailable/u);
    assert.ok([...h.host.querySelectorAll<HTMLInputElement>("input")].every(input => input.disabled));
    assert.doesNotMatch(h.host.textContent ?? "", /Missing/u);
  });
});

import { renderToStaticMarkup } from "react-dom/server";
import type { SettingsSaveState } from "../../../../src/dashboard/surfaces/settings/editor/settings-attempt-model.js";
import { SettingsSaveFeedback } from "../../../../src/dashboard/surfaces/settings/editor/settings-feedback.js";
it.each([
  [{ state: "conflict", message: "Current revision changed" }, ""],
  [{ state: "refused", message: "Draft refused" }, ""],
  [{ state: "applied", replayed: false }, "Saved"],
  [{ state: "applied", replayed: true }, "Already saved"],
] satisfies [SettingsSaveState, string][])("shows only a landed save inline for %j, never a button", (save, text) => {
  const html = renderToStaticMarkup(createElement(SettingsSaveFeedback, { save }));
  assert.equal(html.includes(text || "Credentials"), text !== "");
  assert.equal(html.includes("<button"), false);
});

it("retains applied feedback until the next draft changes its state", async () => {
  vi.useFakeTimers();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(SettingsSaveFeedback, {
      save: { state: "applied", replayed: true },
    })));
    assert.match(host.textContent ?? "", /Already saved/u);
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    assert.match(host.textContent ?? "", /Already saved/u);
    await act(async () => root.render(createElement(SettingsSaveFeedback, { save: { state: "idle" } })));
    assert.equal(host.textContent, "");
    assert.doesNotMatch(host.textContent ?? "", /Already saved/u);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
  }
});

import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { SettingsPage } from "../../../../src/dashboard/surfaces/settings/settings.js";

describe("closing Settings", () => {
  it("closes on Back to app and on Escape unless a dialog or list has the key", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const closed = vi.fn();
    try {
      await act(async () => root.render(createElement(DashboardClientProvider, {
        client: {} as DashboardClient,
        children: createElement(SettingsPage, { navigation: { section: "budgets", onClose: closed, onSection: () => undefined },
          profile: { actorId: "local-operator", profileName: "Synthetic Operator", descriptorFingerprint: "a".repeat(64) } }),
      })));
      const exit = host.querySelector<HTMLButtonElement>('button[aria-label="Back to app, Close settings"]');
      assert.ok(exit);
      assert.equal(exit.textContent, "Back to app");
      assert.ok(exit.querySelector("svg.lucide-arrow-left"));
      assert.equal(host.querySelector('nav[aria-label="Settings sections"] h2')?.textContent, "Settings");
      const dialog = document.body.appendChild(document.createElement("div"));
      dialog.setAttribute("role", "dialog");
      const inner = dialog.appendChild(document.createElement("button"));
      await act(async () => { inner.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
      assert.equal(closed.mock.calls.length, 0);
      dialog.remove();
      await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
      assert.equal(closed.mock.calls.length, 1);
      await act(async () => { exit.click(); });
      assert.equal(closed.mock.calls.length, 2);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

function credentialsPage(client: DashboardClient) {
  const render = mountReopenable(client, () => createElement(SettingsPage, {
    navigation: { section: "credentials", onClose: () => undefined, onSection: () => undefined },
    profile: { actorId: "local-operator", profileName: "Synthetic Operator", descriptorFingerprint: "d".repeat(64) },
  }));
  const field = () => host?.querySelector<HTMLInputElement>('input[name="ucpathUserId"]') ?? assert.fail("missing username");
  const notice = () => host?.querySelector(".settings-save-problem")?.textContent;
  const type = (value: string) => act(async () => {
    const input = field();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const submit = () => act(async () => field().form?.requestSubmit());
  return { render, field, notice, type, submit };
}

async function reopenCredentialSave(verify: () => Promise<void>, mode: "confirmed" | "pending" | "lost" = "confirmed", staleReads = [3], previous?: string) {
  const authority = await syntheticSettingsAuthority();
  cleanups.push(authority.close);
  if (previous) assert.equal(authority.protectedApply({ ucpathUserId: { set: previous } }).state, "applied");
  const before = authority.read();
  const revision = authority.credentials.read().revision;
  const resume = Promise.withResolvers<void>();
  const counts = { writes: 0, readsAfterWrite: 0 };
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    if (url.endsWith("/commands") && typeof init?.body === "string") {
      counts.writes++;
      await resume.promise;
      const result = authority.execute(ProtectedSettingsCommandRequestSchema.parse(JSON.parse(init.body)));
      if (mode === "lost") throw new Error("lost reply");
      return Response.json(result);
    }
    if (!url.endsWith("/settings/editable")) throw new Error("unexpected request");
    if (authority.credentials.read().revision === revision) return Response.json(before);
    const readsAfterWrite = ++counts.readsAfterWrite;
    if (readsAfterWrite === (mode === "lost" ? 1 : 2)) await verify();
    return Response.json(staleReads.includes(readsAfterWrite) ? before : authority.read());
  } });
  const { render, field, notice, type, submit } = credentialsPage(client);
  await render(true);
  await type("synthetic-reopened");
  await submit();
  assert.equal(counts.writes, 1);
  await render(false);
  await render(true);
  assert.equal(field().disabled, true);
  const finish = async () => { await act(async () => resume.resolve()); };
  if (mode === "lost") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  if (mode !== "pending") await finish();
  if (mode === "lost") await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  assert.equal(counts.readsAfterWrite, mode === "pending" ? 0 : mode === "lost" ? 1 : 2);
  return { authority, revision, counts, field, notice, render, finish };
}

it("keeps reopened credentials locked through failed and mismatched verification until Retry reads the saved revision", async () => {
  const { authority, revision, counts, field, notice } = await reopenCredentialSave(async () => { throw new Error("offline"); });
  assert.equal(notice(), "Could not confirm the save");
  assert.equal(field().disabled, true);
  const first = host?.querySelector(".settings-save-problem");
  assert.ok(first);
  await act(async () => button("Retry").click());
  assert.equal(first.isConnected, false);
  assert.equal(counts.readsAfterWrite, 3);
  assert.equal(notice(), "Could not confirm the save");
  assert.equal(field().disabled, true);
  await act(async () => button("Retry").click());
  assert.equal(counts.readsAfterWrite, 4);
  assert.equal(notice(), undefined);
  assert.equal(field().disabled, false);
  assert.equal(field().value, "synthetic-reopened");
  assert.equal(authority.credentials.read().revision, revision + 1);
  assert.equal(authority.credentials.read().entries.ucpathUserId?.value, "synthetic-reopened");
  assert.equal(counts.writes, 1);
});

it.each(["pending", "failed"])("explains the credential hold across visits when authority changes with %s verification", async phase => {
  const read = Promise.withResolvers<void>();
  const { authority, revision, counts, field, notice, render } = await reopenCredentialSave(async () => {
    if (phase === "failed") throw new Error("offline");
    await read.promise;
  });
  const retry = phase === "failed" ? button("Retry") : undefined;
  if (phase === "failed") assert.ok(retry);
  const replacement = "2026-08-28T18:01:00.000Z";
  const held = (readsAfterWrite: number) => {
    assert.equal(notice(), "The dashboard changed before the result could be confirmed.");
    assert.equal(host?.querySelector(".settings-save-problem button") === null, true);
    assert.equal(field().disabled, true);
    assert.deepEqual(counts, { writes: 1, readsAfterWrite });
    assert.equal(authority.credentials.read().revision, revision + 1);
    assert.equal(authority.credentials.read().entries.ucpathUserId?.value, "synthetic-reopened");
  };
  await render(true, replacement);
  held(3);
  await act(async () => retry?.click());
  held(3);
  await render(false, replacement);
  await render(true, replacement);
  held(4);
  await act(async () => read.resolve());
  held(4);
});

it("ignores an earlier day’s matching credential verification until the current day verifies", async () => {
  const read = Promise.withResolvers<void>();
  const { authority, revision, counts, field, notice, render } = await reopenCredentialSave(() => read.promise, "confirmed", [3, 4]);
  const previous = field().value;
  await render(true, undefined, 1);
  const held = () => {
    assert.equal(notice(), "Could not confirm the save");
    assert.equal(field().disabled, true);
    assert.equal(field().value, previous);
    assert.deepEqual(counts, { writes: 1, readsAfterWrite: 4 });
  };
  held();
  await act(async () => read.resolve());
  held();
  await act(async () => button("Retry").click());
  assert.equal(notice(), undefined);
  assert.equal(field().disabled, false);
  assert.equal(field().value, "synthetic-reopened");
  assert.equal(authority.credentials.read().revision, revision + 1);
  assert.deepEqual(counts, { writes: 1, readsAfterWrite: 5 });
});

it.each(["pending", "lost"] as const)("explains a %s credential reply across replacement and reopening", async mode => {
  const read = Promise.withResolvers<void>();
  const { authority, revision, counts, field, notice, render, finish } = await reopenCredentialSave(() => read.promise, mode, [2, 3], "synthetic-previous");
  const replacement = "2026-08-28T18:01:00.000Z";
  const held = () => {
    assert.equal(notice(), "The dashboard changed before the result could be confirmed.");
    assert.equal(host?.querySelector(".settings-save-problem button") === null, true);
    assert.equal(field().disabled, true);
    assert.equal(field().value, "");
    assert.equal(counts.writes, 1);
  };
  await render(true, replacement);
  held();
  await render(false, replacement);
  await finish();
  if (mode === "pending") assert.deepEqual(counts, { writes: 1, readsAfterWrite: 0 });
  await act(async () => read.resolve());
  await render(true, replacement);
  held();
  assert.equal(authority.credentials.read().revision, revision + 1);
  assert.equal(authority.credentials.read().entries.ucpathUserId?.value, "synthetic-reopened");
  assert.equal(counts.readsAfterWrite, mode === "pending" ? 1 : 3);
});

it("follows a pending credential reply after a day change without another save", () => followDayChange("pending"));
it("holds a lost credential reply after a day change without another save", () => followDayChange("lost"));

async function followDayChange(mode: "pending" | "lost") {
  const read = Promise.withResolvers<void>();
  const { authority, revision, counts, field, notice, render, finish } = await reopenCredentialSave(() => read.promise, mode, []);
  await render(true, undefined, 1);
  assert.equal(field().disabled, true);
  assert.equal(host?.querySelector(".settings-save-problem button") === null, true);
  if (mode === "pending") await finish();
  assert.deepEqual(counts, { writes: 1, readsAfterWrite: 2 });
  assert.equal(field().disabled, true);
  await act(async () => read.resolve());
  if (mode === "lost") {
    assert.equal(field().disabled, true);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    assert.equal(notice(), "Could not confirm the save");
    assert.equal(host?.querySelector(".settings-save-problem button") === null, true);
  }
  assert.equal(field().disabled, mode === "lost");
  assert.equal(field().value, "synthetic-reopened");
  if (mode === "pending") assert.equal(notice(), undefined);
  assert.equal(authority.credentials.read().revision, revision + 1);
  assert.deepEqual(counts, { writes: 1, readsAfterWrite: mode === "pending" ? 2 : 3 });
}

async function unlandedCredentialSave(outcome: "rejected" | "conflicting") {
  const authority = await syntheticSettingsAuthority();
  cleanups.push(authority.close);
  assert.equal(authority.protectedApply({ ucpathUserId: { set: "synthetic-stored" } }).state, "applied");
  const reply = Promise.withResolvers<void>();
  const counts = { writes: 0 };
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    if (url.endsWith("/settings/editable")) return Response.json(authority.read());
    if (!url.endsWith("/commands") || typeof init?.body !== "string") throw new Error("unexpected request");
    const command = ProtectedSettingsCommandRequestSchema.parse(JSON.parse(init.body));
    if (++counts.writes > 1) return Response.json(authority.execute(command));
    await reply.promise;
    if (outcome === "rejected") return Response.json({ state: "rejected", commandId: command.commandId, code: "not-editable", message: "Synthetic refusal" });
    assert.equal(authority.protectedApply({ ucpathUserId: { set: "synthetic-newer" } }).state, "applied");
    return Response.json(authority.execute(command));
  } });
  const page = credentialsPage(client);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await page.render(true);
  await page.type("synthetic-typed");
  await page.submit();
  assert.equal(counts.writes, 1);
  assert.equal(page.field().disabled, true);
  const finish = async () => {
    await act(async () => reply.resolve());
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  };
  return { ...page, counts, finish, stored: () => authority.credentials.read().entries.ucpathUserId?.value };
}

it.each(["rejected", "conflicting"] as const)("keeps the typed credential of a %s save after a day change until the operator saves again", async outcome => {
  const { counts, field, finish, notice, render, stored, submit } = await unlandedCredentialSave(outcome);
  await render(true, undefined, 1);
  assert.equal(field().disabled, true);
  await finish();
  const kept = () => {
    assert.equal(notice(), "Credentials weren't saved");
    assert.equal(field().disabled, false);
    assert.equal(field().value, "synthetic-typed");
    assert.equal(stored(), outcome === "rejected" ? "synthetic-stored" : "synthetic-newer");
    assert.equal(counts.writes, 1);
  };
  kept();
  await act(async () => {
    field().focus();
    field().blur();
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  kept();
  await submit();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  assert.equal(counts.writes, 2);
  assert.equal(stored(), "synthetic-typed");
  assert.equal(notice(), undefined);
});

it.each(["rejected", "conflicting"] as const)("masks the submitted credential of a %s save once another authority is shown", async outcome => {
  const { counts, field, finish, render } = await unlandedCredentialSave(outcome);
  await render(true, "2026-08-28T18:01:00.000Z");
  const masked = () => {
    assert.equal(field().value, "");
    assert.doesNotMatch(document.body.innerHTML, /synthetic-typed/u);
    assert.equal(counts.writes, 1);
  };
  masked();
  await finish();
  masked();
});
