// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import type { ChatGptAccountQueries } from "../../../../../src/dashboard/client/queries/chatgpt-account-queries.js";
import { DashboardAccessContext } from "../../../../../src/dashboard/state/client-context-model.js";
import { createPreviewChatGptAccountPort, type ChatGptAccountPort, type ChatGptAccountSnapshot } from "../../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js";
import { ChatGptAccountSettings } from "../../../../../src/dashboard/surfaces/settings/general/chatgpt-account.js";
import { ChatGptAccountStatusSchema, type ChatGptAccountStatus, type ChatGptAccountView } from "../../../../../src/models/dashboard/chatgpt-account.js";
import { ERROR_CATALOG } from "../../../../../src/models/failures/error-catalog.js";
import { chatGptStatusFixture } from "../../../../support/helpers/chatgpt-status-fixture.js";
import { account, setup } from "./chatgpt-account-model.served-fixture.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
beforeEach(() => { vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }); });
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const expired = chatGptStatusFixture({ state: "expired" });
const refused = ChatGptAccountStatusSchema.parse({ ...expired, connection: { ...expired.connection, failureCode: "CHATGPT_RENEWAL_REFUSED" } });
const nameOf = (node: Element) => node.getAttribute("aria-label") ?? node.textContent ?? "";
const row = () => document.querySelector('[data-settings-path="chatgpt.account"]');
const question = () => document.querySelector('[role="dialog"]');
const buttons = (region: Element | null) => [...region?.querySelectorAll("button") ?? []];
const offered = () => buttons(row()).map(node => [nameOf(node), !node.disabled]);
const READY = [["Reconnect", true], ["Disconnect", true]];

async function mount(port: ChatGptAccountPort, access: "installed" | "sample" = "installed"): Promise<void> {
  await act(async () => root?.unmount());
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  root = createRoot(host);
  await act(async () => root?.render(createElement(DashboardAccessContext.Provider, { value: access },
    createElement(ChatGptAccountSettings, { port }))));
}

async function press(region: Element | null, name: string): Promise<void> {
  const button = buttons(region).find(node => nameOf(node) === name);
  assert.ok(button, `button ${name}`);
  await act(async () => { button.click(); });
}

function heldPort(held: ChatGptAccountView): ChatGptAccountPort {
  const snapshot: ChatGptAccountSnapshot = { state: "unavailable", code: "CHATGPT_RENEWAL_REFUSED", message: ERROR_CATALOG.CHATGPT_RENEWAL_REFUSED.text, account: held };
  return { ...createPreviewChatGptAccountPort(), getSnapshot: () => snapshot };
}

it("shows one status, then only Reconnect and Disconnect, when this copy cannot renew the session", async () => {
  await mount(heldPort({ state: "expired" }));
  assert.equal(row()?.textContent, "ChatGPTSession expiredReconnect");
  assert.deepEqual([...row()?.querySelectorAll("a, button") ?? []].map(nameOf), ["Reconnect", "Disconnect"]);
  assert.equal(row()?.querySelector('[role="alert"]') === null, true);
});

it("disconnects once, starts one sign-in and leaves the account signed out when that sign-in is cancelled", async () => {
  const signOut = Promise.withResolvers<Awaited<ReturnType<ChatGptAccountQueries["signOutChatGpt"]>>>();
  let served: ChatGptAccountStatus = refused, signOuts = 0;
  const { port, calls } = setup({ chatGptAccount: async () => served, completeChatGptSignIn: () => new Promise(() => undefined),
    signOutChatGpt: () => {
      signOuts++;
      return signOut.promise;
    } });
  const starts = () => calls.filter(call => call === "start").length;
  try {
    await mount(port);
    assert.deepEqual(offered(), READY);
    await press(row(), "Reconnect");
    assert.equal(signOuts, 0);
    await press(question(), "Reconnect");
    assert.equal(question() === null, true);
    assert.deepEqual(offered(), [["Reconnect", false], ["Disconnect", false]]);
    await press(row(), "Reconnect");
    assert.equal(question() === null, true);
    assert.deepEqual([signOuts, starts()], [1, 0]);
    served = chatGptStatusFixture({ state: "signed-out" });
    await act(async () => { signOut.resolve({ state: "signed-out", remoteRevocation: "confirmed" }); });
    assert.match(row()?.textContent ?? "", /Finish in your browser/u);
    await press(row(), "Cancel");
    assert.deepEqual(offered(), [["Connect", true]]);
    assert.deepEqual([signOuts, starts(), calls.filter(call => call === "cancel").length], [1, 1, 1]);
  } finally { port.dispose(); }
});

it("starts no sign-in when the expired session cannot be disconnected, and offers Reconnect after Retry", async () => {
  const code = "CHATGPT_CREDENTIAL_CONFLICT";
  const { port, calls } = setup({ chatGptAccount: async () => refused,
    signOutChatGpt: async () => ({ state: "refused", code, message: ERROR_CATALOG[code].text }) });
  try {
    await mount(port);
    await press(row(), "Reconnect");
    await press(question(), "Reconnect");
    assert.deepEqual(offered(), [["Retry", true]]);
    assert.equal(calls.includes("start"), false);
    await press(row(), "Retry");
    assert.deepEqual(offered(), READY);
    assert.equal(calls.includes("start"), false);
  } finally { port.dispose(); }
});

it("closes the Reconnect question and holds both actions while the account is read again", async () => {
  const reread = Promise.withResolvers<ChatGptAccountStatus>();
  let reads = 0;
  const { port, calls } = setup({ chatGptAccount: () => reads++ === 0 ? Promise.resolve(refused) : reread.promise });
  try {
    await mount(port);
    await press(row(), "Reconnect");
    assert.ok(question());
    let refreshing: Promise<void> | undefined;
    await act(async () => { refreshing = port.refresh(); });
    assert.equal(question() === null, true);
    assert.deepEqual(offered(), [["Reconnect", false], ["Disconnect", false]]);
    await act(async () => {
      reread.resolve(refused);
      await refreshing;
    });
    assert.deepEqual(offered(), READY);
    assert.equal(question() === null, true);
    assert.equal(calls.includes("open"), false);
  } finally { port.dispose(); }
});

it("shows Reconnect and Disconnect off in a read-only dashboard", async () => {
  await mount(heldPort({ state: "expired" }), "sample");
  assert.deepEqual(offered(), [["Reconnect", false], ["Disconnect", false]]);
  await press(row(), "Reconnect");
  assert.equal(question() === null, true);
});

it("offers Reconnect for a refused renewal only when the session has expired", async () => {
  await mount(heldPort({ state: "expired" }));
  assert.deepEqual(offered(), READY);
  await mount(heldPort(account));
  assert.deepEqual(offered(), [["Retry", true]]);
});
