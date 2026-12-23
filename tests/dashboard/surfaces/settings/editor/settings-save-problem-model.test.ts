// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { it, vi } from "vitest";
import type { SettingsSaveProblemListener } from "../../../../../src/dashboard/surfaces/settings/editor/settings-attempt-model.js";
import { SettingsPage } from "../../../../../src/dashboard/surfaces/settings/settings.js";
import { mountReopenable, settingsClient } from "../settings.editor-harness.js";

const values = { name: "Jordan Lee", initials: "JL", timekeeper: "Casey Morgan Park", timekeeperInitials: "CMP" };
const rows = () => [...document.querySelectorAll('.settings-content [role="alert"][data-notice]')].map(row => row.textContent).filter(text => text?.includes("not saved"));

async function saveTimekeeperName() {
  await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Edit timekeeper name"]')?.click());
  const dialog = document.querySelector('[role="dialog"]');
  const input = dialog?.querySelector<HTMLInputElement>('input[aria-label="Timekeeper name"]');
  assert.ok(dialog && input);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "Sam Rivera");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => [...dialog.querySelectorAll("button")].find(button => button.textContent === "Save")?.click());
}

it.each([
  ["another section is open", { open: true, rows: ["Timekeeper name not saved"], toasts: [] }],
  ["Settings is closed", { open: false, rows: [], toasts: ["Timekeeper name not saved"] }],
] as const)("shows an Account detail that fails in the right place when %s", async (_case, expected) => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const { client } = await settingsClient([]);
  const readBack = Promise.withResolvers<typeof values>();
  const onSaveProblem = vi.fn<SettingsSaveProblemListener>();
  const readAccount = vi.fn(() => readBack.promise);
  let section = "account";
  const render = mountReopenable(client, () => createElement(SettingsPage, {
    navigation: { section, onSection() {}, onClose() {} },
    save: { onSaveProblem },
    profile: { actorId: "local-operator", profileName: "Synthetic Operator", descriptorFingerprint: "d".repeat(64),
      accountPage: { values, details: () => Promise.reject(new Error("offline")), readAccount } },
  }));
  await render(true);
  await saveTimekeeperName();
  await vi.waitFor(() => assert.equal(readAccount.mock.calls.length, 1));
  assert.deepEqual(rows(), []);
  section = "general";
  await render(expected.open);
  await act(async () => readBack.resolve(values));
  await vi.waitFor(async () => {
    await act(async () => {});
    assert.equal(rows().length + onSaveProblem.mock.calls.length, 1);
  }, { timeout: 4500 });
  assert.deepEqual(rows(), expected.rows);
  assert.deepEqual(onSaveProblem.mock.calls.map(([problem]) => problem.title), expected.toasts);
});
