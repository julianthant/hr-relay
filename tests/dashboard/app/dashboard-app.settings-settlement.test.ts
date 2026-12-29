// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, describe, it, vi } from "vitest";
import { CommandExecutor } from "../../../src/dashboard/app/commands/command-executor.js";
import { createPersonPreferences } from "../../../src/dashboard/state/person-preferences-model.js";
import { ProtectedSettingsApplyInputSchema } from "../../../src/models/config/protected-settings.js";
import { CommandRequestSchema, deriveSettingsCommandFingerprint, ProtectedSettingsCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { createDashboardAppTransport, settle } from "../../support/helpers/dashboard/dashboard-app-transport.js";
import { syntheticSettingsAuthority } from "../../support/helpers/dashboard/settings-harness.js";

const { dispose, disposers, mount } = createDashboardAppTransport();
afterEach(dispose);

const saveRows = () => [...document.querySelectorAll('.settings-content [role="alert"][data-notice]')];
const settledRow = (words: RegExp) => vi.waitFor(async () => {
  await act(async () => {});
  assert.deepEqual(saveRows().map(node => words.test(node.textContent ?? "")), [true]);
}, { timeout: 3000 });
const liveToasts = () => [...document.querySelectorAll('[data-slot="toast"]')].filter(node => !node.hasAttribute("data-ending-style"));

async function settledToast(text: RegExp) { await vi.waitFor(async () => { await settle(); assert.ok(liveToasts().some(node => text.test(node.textContent ?? "")), `no toast ${text}`); }, { timeout: 8000, interval: 50 }); }

async function editField(host: HTMLElement, field: string, value: string) {
  const find = () => [...host.querySelectorAll("label")].find(candidate => candidate.textContent?.trim() === field);
  for (let tries = 0; find() === undefined && tries < 20; tries++) await settle();
  const label = find();
  assert.ok(label);
  const input = document.getElementById(label.htmlFor);
  assert.ok(input instanceof HTMLInputElement);
  await act(async () => {
    input.focus();
    const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    if (typeof descriptor?.set !== "function") throw new Error("fixture input setter missing");
    descriptor.set.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => input.blur());
  await settle();
}

describe("real mounted dashboard through the typed mock transport", () => {
  for (const stored of [false, true]) it(`settles an ordinary save whose reply was lost from its read-back (${stored ? "stored" : "not stored"})`, async () => {
    const commands: unknown[] = [];
    const authority = await syntheticSettingsAuthority(); disposers.push(authority.close);
    let readbackStarted = false;
    const readback = Promise.withResolvers<void>(); disposers.push(() => readback.resolve());
    const h = await mount({ search: "settings=performance", settingsRead: async () => {
      const document = authority.read();
      if (commands.length > 0) {
        readbackStarted = true;
        await readback.promise;
      }
      return document;
    }, command: body => {
      commands.push(body);
      if (stored) authority.execute(CommandRequestSchema.parse(body));
      return Promise.reject(new Error("private-transport-sentinel"));
    } });
    const label = [...h.host.querySelectorAll("label")].find(candidate => candidate.textContent?.trim() === "Task");
    assert.ok(label, "missing Task label");
    const input = document.getElementById(label.htmlFor);
    assert.ok(input instanceof HTMLInputElement);
    const original = input.value;
    assert.notEqual(original, "240");
    await act(async () => {
      input.focus();
      const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
      if (typeof descriptor?.set !== "function") throw new Error("fixture input setter missing");
      descriptor.set.call(input, "240");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => input.blur());
    await vi.waitFor(() => assert.equal(readbackStarted, true), { timeout: 3000 });
    assert.equal(liveToasts().length, 0, "nothing is shown while the save is read back");
    assert.equal(saveRows()[0]?.textContent, "Could not confirm the save");
    const row = input.closest("[data-settings-path]");
    if (stored) {
      assert.ok(row);
      assert.ok(row.querySelector('[role="status"][aria-label="Saving"]'));
    }
    await act(async () => readback.resolve());
    if (stored) {
      await vi.waitFor(async () => {
        await act(async () => {});
        assert.equal(row?.querySelector('[role="status"][aria-label="Saving"]') === null, true);
      }, { timeout: 3000 });
    } else await settledRow(/Settings not saved/u);
    assert.equal(liveToasts().length, 0, "the failure is no toast");
    const rows = saveRows();
    assert.equal(rows.length, stored ? 0 : 1, stored ? "a save found by reading back shows no message" : "one failure row");
    if (!stored) assert.match(rows[0]?.textContent ?? "", /^Settings not saved$/u);
    assert.doesNotMatch(document.body.textContent ?? "", /unconfirmed|outcome is uncertain|Command result|private-transport-sentinel/u);
    assert.equal([...document.querySelectorAll("button")].some(candidate => candidate.textContent === "Retry exact attempt"), false);
    assert.equal(input.value, stored ? "240" : original);
    assert.equal(input.disabled, false, "the field works again without a reload");
    assert.equal(commands.length, 1, "a lost reply is read back, never resent");
  });

  it("shows one success message for a confirmed ordinary Settings save", () => ordinaryReply("confirmed"));
  it.each(["conflict", "refused"] as const)("shows one inline refusal for an ordinary Settings save on a %s reply", ordinaryReply);

  async function ordinaryReply(settlement: "confirmed" | "conflict" | "refused") {
    const commands: unknown[] = [];
    const authority = await syntheticSettingsAuthority();
    disposers.push(authority.close);
    const h = await mount({ search: "settings=performance", settingsRead: authority.read, command: body => {
      commands.push(body);
      const command = CommandRequestSchema.parse(body);
      if (settlement === "confirmed") {
        const reply = authority.execute(command);
        h.settingsRow(authority.read());
        return Promise.resolve(Response.json(reply));
      }
      return Promise.resolve(Response.json(settlement === "conflict"
        ? { state: "conflict", commandId: command.commandId, currentVersion: 0, message: "Synthetic conflict" }
        : { state: "rejected", commandId: command.commandId, code: "invalid-value", message: "Synthetic refusal" }));
    } });
    const label = [...h.host.querySelectorAll("label")].find(candidate => candidate.textContent?.trim() === "Task");
    assert.ok(label, "missing Task label");
    const input = document.getElementById(label.htmlFor);
    assert.ok(input instanceof HTMLInputElement);
    const original = input.value;
    assert.notEqual(original, "240");
    await act(async () => {
      input.focus();
      const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
      if (typeof descriptor?.set !== "function") throw new Error("fixture input setter missing");
      descriptor.set.call(input, "240");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    assert.equal(input.value, "240", "the new value shows at once");
    await act(async () => input.blur());
    await settle();
    assert.equal(commands.length, 1);
    const toasts = [...document.querySelectorAll('[data-slot="toast"]')].filter(node => !node.hasAttribute("data-ending-style"));
    const messages = [...toasts, ...saveRows()];
    assert.equal(messages.length, 1);
    assert.doesNotMatch(messages[0]?.textContent ?? "", /save unconfirmed|Command result|Synthetic/u);
    if (settlement === "confirmed") {
      assert.match(toasts[0]?.textContent ?? "", /Saved Task/u);
      assert.equal(input.value, "240");
    } else {
      assert.match(saveRows()[0]?.textContent ?? "", /Settings not saved/u);
      assert.match(saveRows()[0]?.textContent ?? "", /^Settings not saved$/u);
      assert.equal(input.value, original);
    }
    assert.equal([...document.querySelectorAll("button")].some(candidate => candidate.textContent === "Retry exact attempt"), false);
    await settle();
    assert.equal(commands.length, 1, "a settled save is never retried");
  }

  it("shows each refused Settings save as a new message, so a second failure is announced again", async () => {
    const commands: unknown[] = [];
    const authority = await syntheticSettingsAuthority();
    disposers.push(authority.close);
    const h = await mount({ search: "settings=performance", settingsRead: authority.read, command: body => {
      const command = CommandRequestSchema.parse(body);
      commands.push(command);
      return Promise.resolve(Response.json({ state: "rejected", commandId: command.commandId, code: "invalid-value", message: "Synthetic refusal" }));
    } });
    await editField(h.host, "Task", "240");
    await settledRow(/Settings not saved/u);
    const [first] = saveRows();
    await editField(h.host, "Task", "250");
    await vi.waitFor(async () => {
      await settle();
      assert.equal(commands.length, 2);
      assert.equal(first?.isConnected, false);
    }, { timeout: 3000 });
    await settledRow(/Settings not saved/u);
    assert.equal(liveToasts().length, 0);
  });

  it("ends a display preference save at once when the stream stops while it waits for its row", async () => {
    const authority = await syntheticSettingsAuthority(); disposers.push(authority.close);
    const preferences = createPersonPreferences("person");
    let commands = 0;
    const h = await mount({ preferences, settingsRead: authority.read, command: body => {
      commands += 1;
      return Promise.resolve(Response.json(authority.execute(CommandRequestSchema.parse(body))));
    } });
    await act(async () => { h.settingsRow(authority.read()); });
    assert.equal(preferences.snapshot().state, "ready");
    const animations = !preferences.snapshot().value.animations;
    let saving: ReturnType<typeof preferences.change> | undefined;
    await act(async () => { saving = preferences.change({ "preferences.animations": { set: animations } }); });
    await settle();
    assert.equal(commands, 1); assert.equal(preferences.snapshot().state, "saving");
    await h.stop();
    assert.equal(preferences.snapshot().state, "ready", "the stop ends the wait, not its bound");
    assert.equal(await saving, false);
    assert.equal(preferences.snapshot().problem, "Could not confirm the save");
    const notices = () => [...document.querySelectorAll("[data-notice]")].filter(row => row.textContent === "Could not confirm the save");
    assert.equal(notices().length, 1);
    assert.equal(liveToasts().length, 0);
    const settings = h.host.querySelector<HTMLButtonElement>('button[aria-label="Settings"]');
    assert.ok(settings);
    await act(async () => settings.click());
    await vi.waitFor(() => assert.equal(preferences.snapshot().problem, undefined));
    assert.equal(preferences.snapshot().value.animations, animations);
    assert.equal(notices().length, 0);
    assert.equal(liveToasts().length, 0);
  });

  it("shows a queued preference edit that lost to a newer value as one toast that goes away", async () => {
    const authority = await syntheticSettingsAuthority();
    disposers.push(authority.close);
    const preferences = createPersonPreferences("person");
    let commands = 0;
    const h = await mount({ preferences, settingsRead: authority.read, command: body => {
      commands += 1;
      return Promise.resolve(Response.json(authority.execute(CommandRequestSchema.parse(body))));
    } });
    await act(async () => { h.settingsRow(authority.read()); });
    const animations = !preferences.snapshot().value.animations;
    const search = "preferences.shortcuts.bindings.search";
    let saving: Promise<unknown[]> | undefined;
    await act(async () => {
      saving = Promise.all([preferences.change({ "preferences.animations": { set: animations } }),
        preferences.change({ [search]: { set: ["Meta+y"] } })]);
    });
    await settle();
    assert.equal(commands, 1, "the second edit waits for the first save");
    assert.equal(authority.apply({ [search]: { set: ["Meta+u"] } }).state, "applied");
    await act(async () => {
      h.settingsRow(authority.read());
      await saving;
    });
    const sentence = "Preference changed before your edit was saved";
    const toasts = () => liveToasts().filter(node => node.textContent === sentence);
    const rows = () => [...document.querySelectorAll("[data-notice]")].map(row => row.textContent);
    assert.deepEqual(toasts().map(node => [node.getAttribute("data-type"), node.getAttribute("role")]), [["warning", "status"]]);
    assert.deepEqual(rows().filter(text => text === sentence || text?.includes("another window")), []);
    await vi.waitFor(async () => {
      await settle();
      assert.equal(toasts().length, 0);
    }, { timeout: 8000, interval: 50 });
    const press = async (selector: string) => {
      const button = h.host.querySelector<HTMLButtonElement>(selector);
      assert.ok(button, selector);
      await act(async () => button.click());
      await settle();
    };
    await press('button[aria-label="Settings"]');
    assert.equal(saveRows().length, 0);
    await press('button[aria-label="Back to app, Close settings"]');
    assert.equal(toasts().length, 0, "leaving Settings does not show it again");
    assert.equal(preferences.snapshot().problem, undefined);
    assert.equal(commands, 1, "the rejected edit is never sent");
    assert.deepEqual(preferences.snapshot().value.shortcuts.bindings.search, ["Meta+u"], "the newer value stays");
    assert.equal(preferences.snapshot().value.animations, animations);
  });

  it.each(["stored loss", "unstored loss"] as const)("holds credentials without resending after %s", async mode => credentialSettlement(mode));
  it.each(["confirmed", "refused"] as const)("allows a new save but blocks replay after a %s credential reply", async mode => credentialSettlement(mode));

  async function credentialSettlement(mode: "stored loss" | "unstored loss" | "confirmed" | "refused") {
    const execute = vi.spyOn(CommandExecutor.prototype, "execute");
    disposers.push(() => { execute.mockRestore(); });
    const commands: unknown[] = [];
    const authority = await syntheticSettingsAuthority(); disposers.push(authority.close);
    let readbackStarted = false;
    const readback = Promise.withResolvers<void>(); disposers.push(() => readback.resolve());
    const h = await mount({ accountless: true, search: "settings=credentials", settingsRead: async () => {
      const document = authority.read();
      if (commands.length > 0) {
        readbackStarted = true;
        await readback.promise;
      }
      return document;
    }, command: body => {
      commands.push(body);
      const command = ProtectedSettingsCommandRequestSchema.parse(body);
      if (mode === "confirmed" || commands.length > 1) return Promise.resolve(Response.json(authority.execute(command)));
      if (mode === "refused") return Promise.resolve(Response.json({
        state: "rejected", commandId: command.commandId, code: "not-editable", message: "Synthetic refusal",
      }));
      if (mode === "stored loss") {
        const applied = authority.credentials.apply(ProtectedSettingsApplyInputSchema.parse({
          ...command.payload,
          commandId: command.commandId,
          commandFingerprint: deriveSettingsCommandFingerprint(command),
          expectedRevision: command.target.expectedRevision,
          updatedAt: command.requestedAt,
        }));
        assert.equal(applied.state, "applied");
      }
      return Promise.reject(new Error("private-transport-sentinel"));
    } });
    const type = async (value: string) => {
      const label = [...h.host.querySelectorAll("label")].find(candidate => candidate.textContent?.trim() === "UCSD username");
      assert.ok(label, "missing UCSD username label");
      const input = document.getElementById(label.htmlFor);
      assert.ok(input instanceof HTMLInputElement);
      await act(async () => {
        input.focus();
        const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
        if (typeof descriptor?.set !== "function") throw new Error("fixture input setter missing");
        descriptor.set.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => input.blur());
      return input;
    };
    const input = await type("private-credential-sentinel");
    if (mode === "refused") {
      await settledRow(/^Credentials not saved, your draft is kept$/u);
      assert.equal(input.disabled, false);
      assert.equal(liveToasts().length, 0);
    } else {
      await vi.waitFor(() => assert.equal(readbackStarted, true), { timeout: 3000 });
      assert.equal(liveToasts().length, 0, "nothing is shown while the save is read back");
      assert.equal(input.disabled, true, "the credential stays locked during read-back");
      await act(async () => readback.resolve());
    }
    assert.equal(commands.length, 1);
    assert.doesNotMatch(document.body.textContent ?? "", /unconfirmed|outcome is uncertain|Command result|private-credential-sentinel|private-transport-sentinel/u);
    assert.equal([...document.querySelectorAll("button")].some(candidate => candidate.textContent === "Retry exact attempt"), false);
    if (mode === "confirmed") {
      await settledToast(/Saved UCSD username/u);
      assert.equal(saveRows().length, 0);
      assert.equal(input.disabled, false);
    } else if (mode !== "refused") {
      await settledRow(/^Could not confirm the save$/u);
      assert.equal(input.disabled, true);
      assert.equal(liveToasts().length, 0);
      assert.ok(!saveRows()[0]?.querySelector("button"));
      await type("Synthetic credential");
      await settle();
      assert.equal(commands.length, 1, "a lost reply never frees another write");
      assert.equal(input.disabled, true);
      return;
    }
    readback.resolve();
    await type("Synthetic credential");
    await settledToast(/Saved UCSD username/u);
    assert.equal(saveRows().length, 0, "a save that works takes the row away");
    assert.equal(commands.length, 2, "only a definitive result frees the next write");
    const first = ProtectedSettingsCommandRequestSchema.parse(commands[0]);
    const executor = execute.mock.contexts.find(context => context instanceof CommandExecutor);
    assert.ok(executor instanceof CommandExecutor);
    const saved = executor.retainedAttempts().find(item => item.request.commandId === first.commandId);
    assert.ok(saved);
    const replay = await executor.replay(first.commandId, { scope: saved.scope, readback: async () => assert.fail("unexpected replay") });
    assert.ok(replay.kind === "refused" && replay.reason === "locked");
    assert.equal(commands.length, 2);
  }
  it("settles a lost ordinary save and a lost credentials save independently, each with its own result", async () => {
    const commands: ReturnType<typeof CommandRequestSchema.parse>[] = [];
    const authority = await syntheticSettingsAuthority(); disposers.push(authority.close);
    const h = await mount({ accountless: true, search: "settings=performance", settingsRead: authority.read, command: body => {
      const command = CommandRequestSchema.parse(body); commands.push(command);
      const attempts = commands.filter(candidate => candidate.commandId === command.commandId).length;
      if (attempts === 1) return Promise.reject(new Error("Synthetic lost response"));
      return Promise.resolve(Response.json(authority.execute(command)));
    } });
    const edit = (field: string, value: string) => editField(h.host, field, value);
    await edit("Task", "240");
    await settledRow(/Settings not saved/u);
    const credentials = [...h.host.querySelectorAll<HTMLAnchorElement>("a")].find(button => button.textContent?.trim() === "Account");
    assert.ok(credentials); await act(async () => credentials.click()); await settle();
    await edit("UCSD username", "Synthetic credential");
    await settledRow(/^Could not confirm the save$/u);
    assert.ok(!saveRows()[0]?.querySelector("button"));
    assert.equal(liveToasts().length, 0);
    assert.equal(commands.length, 2, "each lost save is read back, never resent");
    assert.notEqual(commands[0]?.commandId, commands[1]?.commandId);
    assert.doesNotMatch(document.body.textContent ?? "", /unconfirmed|Retry exact attempt|outcome is uncertain/u);
  });
});
