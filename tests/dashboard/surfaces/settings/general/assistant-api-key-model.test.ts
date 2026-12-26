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

async function mount(first: AssistantAccessView, answer: (change: AssistantKeyChange) => Promise<AssistantAccessView>, access: "installed" | "sample" = "installed",
  read?: () => Promise<AssistantAccessView>) {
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
    refresh: async () => publish(await (read?.() ?? view)),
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

const nameOf = (node: Element) => node.getAttribute("aria-label") ?? node.textContent;
const buttons = (scope: ParentNode = host) => [...scope.querySelectorAll("button")].map(nameOf);
const field = () => host.querySelector<HTMLInputElement>('input[type="password"]');
const labels = () => [...host.querySelectorAll(".ds-result-row")].map(row => row.textContent ?? "");
const alertText = () => host.querySelector('[role="alert"]')?.textContent;
async function press(label: string, scope: ParentNode = host) {
  const button = [...scope.querySelectorAll("button")].find(node => nameOf(node) === label);
  assert.ok(button, label);
  await act(async () => button.click());
}
const radio = (mode: string) => host.querySelector<HTMLInputElement>(`input[type="radio"][value="${mode}"]`);
const button = (label: string) => [...host.querySelectorAll("button")].find(node => nameOf(node) === label);
const focused = (node: Element | null | undefined) => node != null && document.activeElement === node;
const dropFocusAsBrowsersDo = () => {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
};
const settled = () => act(async () => { await new Promise(resolve => { setTimeout(resolve, 0); }); });
const failure = (code: string) => new DashboardClientError({ kind: "http", message: "refused", status: 503, code });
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

it("offers a private field and Save API key in place of ChatGPT without switching the connection", async () => {
  const { changes, choices } = await mount(NO_KEY, async () => USING_KEY);
  await pick("api-key");
  assert.equal(labels().some(label => label.includes("ChatGPT")), false);
  assert.deepEqual(buttons(), ["Save API key"]);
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
  const { changes, choices } = await mount(NO_KEY, () => reply.promise);
  await pick("api-key");
  const input = type(` ${key} `);
  await press("Save API key");
  assert.equal(input.value, "");
  assert.equal(input.disabled, true);
  assert.deepEqual([input.placeholder, ...buttons()], ["••••••••", "Checking API key"]);
  const choice = radio("api-key");
  assert.ok(choice);
  assert.equal(choice.getAttribute("aria-busy"), "true");
  choice.focus();
  await pick("subscription");
  assert.equal(choice.checked, true);
  assert.deepEqual(choices, []);
  assert.deepEqual(changes, [{ action: "save", key }]);
  await act(async () => reply.resolve(USING_KEY));
  assert.ok(focused(choice));
  assert.equal(choice.getAttribute("aria-busy"), "false");
  assert.ok(field() === null);
  assert.match(host.textContent ?? "", /•{8}/u);
  assert.deepEqual(buttons(), ["Edit API key", "Remove API key"]);
  assert.equal(document.documentElement.outerHTML.includes(key), false);
  assert.equal(JSON.stringify([{ ...localStorage }, { ...sessionStorage }]).includes(key), false);
});

it("rejects an overlong key before sending it", async () => {
  const { changes } = await mount(NO_KEY, async () => USING_KEY);
  await pick("api-key");
  type("x".repeat(4097));
  await press("Save API key");
  assert.deepEqual(changes, []);
  assert.equal(alertText(), "This key did not work");
  assert.equal(field()?.value, "");
});

it("saves with Enter and sends nothing for an empty field", async () => {
  const { changes } = await mount(NO_KEY, async () => USING_KEY);
  await pick("api-key");
  await press("Save API key");
  assert.deepEqual(changes, []);
  const input = type(key);
  await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  assert.deepEqual(changes, [{ action: "save", key }]);
});

it.each([
  ["CHATGPT_KEY_REFUSED", "This key did not work"],
  ["CHATGPT_KEY_UNCHECKED", "Could not check the key, so it was not saved"],
  ["CHATGPT_KEY_UNSAVED", "Could not change the key"],
  ["CHATGPT_KEY_FILE_REFUSED", "Relay cannot use the key file or its folder; remove the key"],
  [undefined, "Could not confirm the change"],
])("says %s in one quiet line and never shows the key as saved", async (code, sentence) => {
  await mount(NO_KEY, () => Promise.reject(new DashboardClientError({ kind: "http", message: "refused", status: 422, ...(code === undefined ? {} : { code }) })));
  await pick("api-key");
  type(key);
  await press("Save API key");
  assert.equal(alertText(), sentence);
  assert.equal(host.querySelector('[role="alert"]')?.className.includes("danger"), false);
  assert.equal(host.querySelectorAll('[role="alert"] svg').length, 1);
  assert.equal(field()?.value, "");
  assert.deepEqual(buttons(), ["Save API key"]);
  assert.doesNotMatch(host.textContent ?? "", /•/u);
});

it("replaces a saved key, or keeps it after Cancel", async () => {
  const { changes } = await mount(USING_KEY, async () => USING_KEY);
  await press("Edit API key");
  assert.ok(document.activeElement === field());
  assert.equal(field()?.value, "");
  await press("Cancel");
  assert.deepEqual(buttons(), ["Edit API key", "Remove API key"]);
  assert.deepEqual(changes, []);
  await press("Edit API key");
  type(key);
  await press("Save API key");
  assert.deepEqual(changes, [{ action: "save", key }]);
  assert.deepEqual(buttons(), ["Edit API key", "Remove API key"]);
});

const escape = async () => {
  const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  await act(async () => field()?.dispatchEvent(event));
  return event.defaultPrevented;
};

it("keeps the saved key on Escape and returns focus to Edit API key", async () => {
  const { changes } = await mount(USING_KEY, async () => USING_KEY);
  await press("Edit API key");
  type(key);
  assert.equal(await escape(), true);
  assert.deepEqual(buttons(), ["Edit API key", "Remove API key"]);
  assert.ok(focused(button("Edit API key")));
  assert.deepEqual(changes, []);
});

it("clears a typed key on Escape and leaves a second Escape to the page when no key is saved", async () => {
  await mount({ mode: "api-key", apiKeyAvailable: false }, async () => USING_KEY);
  type(key);
  assert.equal(await escape(), true);
  assert.equal(field()?.value, "");
  assert.equal(await escape(), false);
  assert.ok(field());
});

it("removes the key only after the confirmation and returns to ChatGPT", async () => {
  const { changes } = await mount(USING_KEY, async () => NO_KEY);
  await press("Remove API key");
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
  const line = labels().find(label => label.includes("cannot use")) ?? "";
  if (mode === "api-key") assert.match(line, /^API key/u);
  else assert.match(line, /^ConnectionRelay cannot use the API key file or its folder(?!;)/u);
  await pick("api-key");
  assert.equal(labels().filter(label => label.includes("cannot use")).length, 1);
  assert.equal(host.querySelector('[role="status"]')?.textContent, "Relay cannot use the key file or its folder; remove the key");
  assert.deepEqual(buttons(), ["Remove API key"]);
  assert.ok(field() === null);
  await press("Remove API key");
  await press("Remove", question());
  assert.deepEqual(changes, [{ action: "remove" }]);
  assert.match(host.textContent ?? "", /ChatGPT/u);
});

it("says where to delete a key that Relay could not remove", async () => {
  const refusal = new DashboardClientError({ kind: "http", message: "refused", status: 503, code: "CHATGPT_KEY_NOT_REMOVED" });
  await mount(FILE_REFUSED, () => Promise.reject(refusal));
  await pick("api-key");
  await press("Remove API key");
  await press("Remove", question());
  assert.equal(alertText(), "Could not remove the key; delete it in the API key file or check its folder");
  assert.ok(document.querySelector('[role="dialog"]') === null);
  assert.ok(host.querySelector('[role="status"]') === null);
  assert.deepEqual(buttons(), ["Remove API key"]);
});

it("returns focus to the field after a refused save and to the connection after an accepted one", async () => {
  const replies = [Promise.withResolvers<AssistantAccessView>(), Promise.withResolvers<AssistantAccessView>()], waiting = replies.values();
  await mount(NO_KEY, () => waiting.next().value?.promise ?? Promise.reject(new Error("unexpected change")));
  await pick("api-key");
  type(key).focus();
  await press("Save API key");
  dropFocusAsBrowsersDo();
  await act(async () => replies[0]?.reject(failure("CHATGPT_KEY_REFUSED")));
  assert.ok(focused(field()));
  type(key);
  await press("Save API key");
  dropFocusAsBrowsersDo();
  await act(async () => replies[1]?.resolve(USING_KEY));
  assert.ok(focused(radio("api-key")));
});

it("leaves focus alone when the operator moved on during the check", async () => {
  const reply = Promise.withResolvers<AssistantAccessView>(), elsewhere = document.createElement("input");
  host.before(elsewhere);
  await mount(NO_KEY, () => reply.promise);
  await pick("api-key");
  type(key);
  await press("Save API key");
  elsewhere.focus();
  await act(async () => reply.reject(failure("CHATGPT_KEY_REFUSED")));
  assert.ok(focused(elsewhere));
  elsewhere.remove();
});

it("returns focus to Edit API key after Cancel and to Remove after a cancelled or failed removal", async () => {
  await mount(USING_KEY, () => Promise.reject(failure("CHATGPT_KEY_NOT_REMOVED")));
  await press("Edit API key");
  await press("Cancel");
  assert.ok(focused(button("Edit API key")));
  await press("Remove API key");
  await press("Cancel", question());
  await settled();
  assert.ok(focused(button("Remove API key")));
  dropFocusAsBrowsersDo();
  await press("Remove API key");
  await press("Remove", question());
  await settled();
  assert.ok(focused(button("Remove API key")));
});

it("moves focus to the connection after a removal", async () => {
  await mount(USING_KEY, async () => NO_KEY);
  await press("Remove API key");
  await press("Remove", question());
  await settled();
  assert.ok(focused(radio("subscription")));
});

it("ties the message to the field, blames the key only when it was refused, and clears it on typing", async () => {
  const codes = ["CHATGPT_KEY_REFUSED", "CHATGPT_KEY_UNCHECKED"].values();
  await mount(NO_KEY, () => Promise.reject(failure(codes.next().value ?? "")));
  await pick("api-key");
  type(key);
  await press("Save API key");
  assert.equal(field()?.getAttribute("aria-invalid"), "true");
  const described = document.getElementById(field()?.getAttribute("aria-describedby") ?? "");
  assert.equal(described?.textContent, "This key did not work");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field(), key);
    field()?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  assert.equal(alertText(), undefined);
  assert.equal(field()?.hasAttribute("aria-describedby"), false);
  await press("Save API key");
  assert.equal(alertText(), "Could not check the key, so it was not saved");
  assert.equal(field()?.hasAttribute("aria-invalid"), false);
});

it.each([
  ["plain words", "please call me tomorrow"],
  ["a key broken over two lines", `${key.slice(0, 9)} ${key.slice(9)}`],
  ["two keys", `${key}\t${key}`],
])("refuses %s in the browser and sends nothing", async (_name, pasted) => {
  const { changes } = await mount(NO_KEY, async () => USING_KEY);
  await pick("api-key");
  type(pasted);
  await press("Save API key");
  assert.deepEqual(changes, []);
  assert.equal(alertText(), "This key did not work");
  assert.equal(field()?.value, "");
});

it("moves focus to Remove when the field leaves after a refused save", async () => {
  const read = Promise.withResolvers<AssistantAccessView>();
  await mount(NO_KEY, () => Promise.reject(failure("CHATGPT_KEY_FILE_REFUSED")), "installed", () => read.promise);
  await pick("api-key");
  type(key);
  await press("Save API key");
  assert.ok(focused(field()));
  await act(async () => read.resolve(FILE_REFUSED));
  assert.ok(focused(button("Remove API key")));
});

it.each(["the check", "the account read"])("leaves focus alone after a click on the empty page during %s", async during => {
  const reply = Promise.withResolvers<AssistantAccessView>(), read = Promise.withResolvers<AssistantAccessView>();
  const clickEmptyPage = () => {
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    dropFocusAsBrowsersDo();
  };
  await mount(NO_KEY, () => reply.promise, "installed", () => read.promise);
  await pick("api-key");
  type(key).focus();
  await press("Save API key");
  dropFocusAsBrowsersDo();
  if (during === "the check") clickEmptyPage();
  await act(async () => reply.reject(failure("CHATGPT_KEY_REFUSED")));
  assert.equal(focused(field()), during === "the account read");
  if (during === "the account read") clickEmptyPage();
  await act(async () => read.resolve(NO_KEY));
  assert.ok(focused(document.body));
});

it("turns every control off on a sample dashboard", async () => {
  await mount(USING_KEY, async () => USING_KEY, "sample");
  assert.deepEqual([...host.querySelectorAll("button")].map(node => [nameOf(node), node.disabled]), [["Edit API key", true], ["Remove API key", true]]);
});
