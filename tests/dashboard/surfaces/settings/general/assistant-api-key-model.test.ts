// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { DashboardClientError } from "../../../../../src/dashboard/client/errors.js";
import { ToastProvider } from "../../../../../src/dashboard/ds/ui.js";
import { DashboardAccessContext } from "../../../../../src/dashboard/state/client-context-model.js";
import type { ChatGptAccountPort, ChatGptAccountSnapshot } from "../../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js";
import { ChatGptAccountSettings } from "../../../../../src/dashboard/surfaces/settings/general/chatgpt-account.js";
import type { AssistantAccessView, AssistantKeyChange } from "../../../../../src/models/dashboard/chatgpt-account.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const key = "synthetic-operator-typed-key";
const NO_KEY: AssistantAccessView = { mode: "subscription", apiKeyAvailable: false };
const USING_KEY: AssistantAccessView = { mode: "api-key", apiKeyAvailable: true };
const FILE_REFUSED: AssistantAccessView = { mode: "subscription", apiKeyAvailable: false, apiKeyProblem: "CHATGPT_KEY_FILE_REFUSED" };
const connected: ChatGptAccountSnapshot = { state: "connected", name: "Operator", email: "operator@example.com", planUsage: "enabled" };
let root: Root | undefined;
let host: HTMLElement;
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(() => {
  act(() => root?.unmount());
  host.remove();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

async function mount(first: AssistantAccessView, answer: (change: AssistantKeyChange) => Promise<AssistantAccessView>, access: "installed" | "sample" = "installed") {
  const changes: AssistantKeyChange[] = [], choices: string[] = [], listeners = new Set<() => void>();
  let view = first;
  const publish = (next: AssistantAccessView) => {
    view = next;
    for (const listener of listeners) listener();
  };
  const port: ChatGptAccountPort = {
    mode: "live", getSnapshot: () => connected, getAssistantAccess: () => view,
    subscribe: listener => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    signIn: () => Promise.resolve(), cancelSignIn: () => Promise.resolve(), signOut: () => Promise.resolve(undefined),
    chooseAssistantAccess: async mode => { choices.push(mode); },
    changeAssistantKey: async change => {
      changes.push(change);
      publish(await answer(change));
    },
  };
  root = createRoot(host);
  const settings = createElement(ToastProvider, { children: createElement(ChatGptAccountSettings, { port }) });
  await act(async () => root?.render(createElement(DashboardAccessContext.Provider, { value: access, children: settings })));
  return { changes, choices };
}

const buttons = (scope: ParentNode = host) => [...scope.querySelectorAll("button")].map(node => node.textContent);
const field = () => host.querySelector<HTMLInputElement>('input[type="password"]');
const labels = () => [...host.querySelectorAll(".ds-result-row")].map(row => row.textContent ?? "");
const alertText = () => host.querySelector('[role="alert"]')?.textContent;
async function press(label: string, scope: ParentNode = host) {
  const button = [...scope.querySelectorAll("button")].find(node => node.textContent === label);
  assert.ok(button, label);
  await act(async () => button.click());
}
function question() {
  const dialog = document.querySelector('[role="dialog"]');
  assert.ok(dialog);
  return dialog;
}
async function pick(mode: string) {
  const option = host.querySelector<HTMLInputElement>(`input[type="radio"][value="${mode}"]`);
  assert.ok(option);
  await act(async () => option.click());
}
function type(value: string) {
  const input = field();
  assert.ok(input);
  input.value = value;
  return input;
}

it("offers a private field and Save in place of ChatGPT without switching the connection", async () => {
  const { changes, choices } = await mount(NO_KEY, async () => USING_KEY);
  await pick("api-key");
  assert.equal(labels().some(label => label.includes("ChatGPT")), false);
  assert.deepEqual(buttons(), ["Save"]);
  assert.equal(field()?.autocomplete, "new-password");
  assert.equal(field()?.value, "");
  assert.deepEqual([changes, choices], [[], []]);
  await pick("subscription");
  assert.ok(field() === null);
  assert.match(host.textContent ?? "", /ChatGPT/u);
  assert.deepEqual([changes, choices], [[], []]);
});

it("clears the field before the answer arrives and then shows only that a key is saved", async () => {
  const reply = Promise.withResolvers<AssistantAccessView>();
  const { changes } = await mount(NO_KEY, () => reply.promise);
  await pick("api-key");
  const input = type(` ${key} `);
  await press("Save");
  assert.equal(input.value, "");
  assert.equal(input.disabled, true);
  assert.deepEqual(changes, [{ action: "save", key }]);
  await act(async () => reply.resolve(USING_KEY));
  assert.ok(field() === null);
  assert.match(host.textContent ?? "", /Saved/u);
  assert.deepEqual(buttons(), ["Replace", "Remove"]);
  assert.equal(document.documentElement.outerHTML.includes(key), false);
  assert.equal(JSON.stringify([{ ...localStorage }, { ...sessionStorage }]).includes(key), false);
});

it("saves with Enter and sends nothing for an empty field", async () => {
  const { changes } = await mount(NO_KEY, async () => USING_KEY);
  await pick("api-key");
  await press("Save");
  assert.deepEqual(changes, []);
  const input = type(key);
  await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  assert.deepEqual(changes, [{ action: "save", key }]);
});

it.each([
  ["CHATGPT_KEY_REFUSED", "This key did not work"],
  ["CHATGPT_KEY_UNCHECKED", "Could not check the key, so it was not saved"],
  ["CHATGPT_KEY_UNSAVED", "Could not change the key"],
  ["CHATGPT_KEY_FILE_REFUSED", "Relay cannot use the saved key file; remove it"],
  [undefined, "Could not confirm the change"],
])("says %s in one quiet line and never shows the key as saved", async (code, sentence) => {
  await mount(NO_KEY, () => Promise.reject(new DashboardClientError({ kind: "http", message: "refused", status: 422, ...(code === undefined ? {} : { code }) })));
  await pick("api-key");
  type(key);
  await press("Save");
  assert.equal(alertText(), sentence);
  assert.equal(host.querySelector('[role="alert"]')?.className.includes("danger"), false);
  assert.equal(host.querySelectorAll('[role="alert"] svg').length, 1);
  assert.equal(field()?.value, "");
  assert.deepEqual(buttons(), ["Save"]);
  assert.doesNotMatch(host.textContent ?? "", /Saved/u);
});

it("replaces a saved key, or keeps it after Cancel", async () => {
  const { changes } = await mount(USING_KEY, async () => USING_KEY);
  await press("Replace");
  assert.ok(document.activeElement === field());
  assert.equal(field()?.value, "");
  await press("Cancel");
  assert.deepEqual(buttons(), ["Replace", "Remove"]);
  assert.deepEqual(changes, []);
  await press("Replace");
  type(key);
  await press("Save");
  assert.deepEqual(changes, [{ action: "save", key }]);
  assert.deepEqual(buttons(), ["Replace", "Remove"]);
});

it("removes the key only after the confirmation and returns to ChatGPT", async () => {
  const { changes } = await mount(USING_KEY, async () => NO_KEY);
  await press("Remove");
  assert.deepEqual(changes, []);
  const dialog = question();
  assert.match(dialog.textContent ?? "", /Remove API key\?/u);
  await press("Remove", dialog);
  assert.deepEqual(changes, [{ action: "remove" }]);
  assert.equal(host.querySelector<HTMLInputElement>('input[value="subscription"]')?.checked, true);
  assert.match(host.textContent ?? "", /ChatGPT/u);
});

it.each(["subscription", "api-key"] as const)("names an unusable key file on %s and offers only Remove", async mode => {
  const { changes } = await mount({ ...FILE_REFUSED, mode }, async () => NO_KEY);
  await pick("api-key");
  assert.equal(host.querySelector('[role="status"]')?.textContent, "Relay cannot use the saved key file; remove it");
  assert.deepEqual(buttons(), ["Remove"]);
  assert.ok(field() === null);
  await press("Remove");
  await press("Remove", question());
  assert.deepEqual(changes, [{ action: "remove" }]);
  assert.match(host.textContent ?? "", /ChatGPT/u);
});

it("says where to delete a key that Relay could not remove", async () => {
  const refusal = new DashboardClientError({ kind: "http", message: "refused", status: 503, code: "CHATGPT_KEY_NOT_REMOVED" });
  await mount(FILE_REFUSED, () => Promise.reject(refusal));
  await pick("api-key");
  await press("Remove");
  await press("Remove", question());
  assert.equal(alertText(), "Could not remove the key; delete it from ~/.config/relay/openai-api-key.env");
  assert.ok(document.querySelector('[role="dialog"]') === null);
  assert.ok(host.querySelector('[role="status"]') === null);
  assert.deepEqual(buttons(), ["Remove"]);
});

it("turns every control off on a sample dashboard", async () => {
  await mount(USING_KEY, async () => USING_KEY, "sample");
  assert.deepEqual([...host.querySelectorAll("button")].map(node => [node.textContent, node.disabled]), [["Replace", true], ["Remove", true]]);
});
