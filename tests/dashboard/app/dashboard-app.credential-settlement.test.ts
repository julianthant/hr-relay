// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it, vi } from "vitest";
import { CommandExecutor } from "../../../src/dashboard/app/commands/command-executor.js";
import { ProtectedSettingsApplyInputSchema } from "../../../src/models/config/protected-settings.js";
import { deriveSettingsCommandFingerprint, ProtectedSettingsCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { createDashboardAppTransport, settle } from "../../support/helpers/dashboard/dashboard-app-transport.js";
import { syntheticSettingsAuthority } from "../../support/helpers/dashboard/settings-harness.js";

const { dispose, disposers, mount } = createDashboardAppTransport();
afterEach(dispose);

const saveRows = () => [...document.querySelectorAll('.settings-content [role="alert"][data-notice]')];
const liveToasts = () => [...document.querySelectorAll('[data-slot="toast"]')].filter(node => !node.hasAttribute("data-ending-style"));

const settledRow = (words: RegExp) => vi.waitFor(async () => {
  await act(async () => {});
  assert.deepEqual(saveRows().map(node => words.test(node.textContent ?? "")), [true]);
}, { timeout: 3000 });

const settledToast = (words: RegExp) => vi.waitFor(async () => {
  await settle();
  assert.ok(liveToasts().some(node => words.test(node.textContent ?? "")), `no toast ${words}`);
}, { timeout: 8000, interval: 50 });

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
    await settledRow(/^Credentials weren't saved\. Your draft is kept\.$/u);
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
