// @vitest-environment jsdom
import { chatGptStatusFixture } from "../../../../support/helpers/chatgpt-status-fixture.js";
import { IsoInstantSchema } from "../../../../../src/rules/identity/ids.js";
import assert from "node:assert/strict";
import { act,createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach,beforeEach,describe,it,vi } from "vitest";
import { createServedChatGptAccountPort,ChatGptAccountContext,type ChatGptAccountPort,type ChatGptAccountSnapshot } from "../../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js";
import type { ChatGptAccountQueries } from "../../../../../src/dashboard/client/queries/chatgpt-account-queries.js";
import { ToastProvider } from "../../../../../src/dashboard/ds/ui.js";
import { ERROR_CATALOG } from "../../../../../src/models/failures/error-catalog.js";
import { ChatGptAccountStateSchema, ChatGptSignInStartSchema, type AssistantAccessView, type ChatGptSignInCompletion } from "../../../../../src/models/dashboard/chatgpt-account.js";
import { ChatGptAccountSettings } from "../../../../../src/dashboard/surfaces/settings/general/chatgpt-account.js";
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const nameOf = (node: Element) => node.getAttribute("aria-label") ?? node.textContent ?? "";
let root: Root | undefined;
let host: HTMLElement | undefined;
beforeEach(() => { vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }); });
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; vi.unstubAllGlobals(); });
function controlledPort(snapshot: ChatGptAccountSnapshot, operations: Partial<Pick<ChatGptAccountPort, "signIn" | "signOut">> = {}): ChatGptAccountPort {
  return { mode: "live", getSnapshot: () => snapshot, subscribe: () => () => undefined,
    signIn: () => Promise.resolve(), cancelSignIn: () => Promise.resolve(), signOut: () => Promise.resolve(undefined), ...operations };
}
describe("General ChatGPT account", () => {
  it("accepts the shared account adapter through context without changing the Settings form", () => {
    const port = controlledPort({ state: "connected", name: "Wired operator", email: "wired@example.com", planUsage: "disabled" });
    const html = renderToStaticMarkup(createElement(ChatGptAccountContext.Provider, { value: port, children: createElement(ChatGptAccountSettings) }));
    assert.match(html, /Wired operator.*wired@example\.com/u);
    assert.match(html, /No plan access/u);
    assert.doesNotMatch(html, /Preview|Jordan Lee/u);
  });
  it("retains the exact verified account while a refresh is unavailable without inventing a command lock", () => {
    const port = controlledPort({ state: "unavailable", message: "Account read failed", account: { state: "connected", name: "Held operator", email: "held@example.com", expiresAt: IsoInstantSchema.parse("2099-01-01T00:00:00.000Z"), planUsage: "enabled" } });
    const html = renderToStaticMarkup(createElement(ChatGptAccountSettings, { port }));
    assert.match(html, /Held operator.*held@example\.com/u);
    assert.match(html, /Account read failed/u);
    assert.match(html, /aria-label="Retry"/u);
    assert.doesNotMatch(html, /Disconnect/u);
    assert.doesNotMatch(html, />Connect</u);
  });
  it("renders loading, unavailable and usage-limit states distinctly", () => {
    const render = (snapshot: ChatGptAccountSnapshot) => renderToStaticMarkup(createElement(ChatGptAccountSettings, { port: controlledPort(snapshot) }));
    const loading = render({ state: "loading" });
    assert.match(loading, /aria-label="Loading ChatGPT account" aria-busy="true"[^>]* class="invisible"/u, "the row keeps its place, unseen until the read is slow");
    assert.doesNotMatch(loading, />Connect</u);
    const failed = render({ state: "unavailable", message: "Account read failed" });
    assert.match(failed, /Could not check ChatGPT/u);
    assert.match(failed, /aria-label="Retry"/u);
    assert.doesNotMatch(failed, /Not connected|>Connect</u);
    const limited = render({ state: "connected", name: "Preview operator", email: "operator@example.com", planUsage: "limit-reached" });
    assert.match(limited, /Usage limit reached/u);
    assert.match(limited, /Manage usage/u);
    assert.doesNotMatch(limited, /Using ChatGPT plan|>Connect</u);
  });
});

it("shows one status line and one Retry after a rejected sign-in", async () => {
  let starts = 0;
  const port = controlledPort({ state: "signed-out" }, { signIn: async () => { starts++; throw new Error("synthetic action failure"); } });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root?.render(createElement(ChatGptAccountSettings, { port })));
  const click = async (label: string) => {
    const found = [...host!.querySelectorAll("button")].find(button => nameOf(button) === label);
    assert.ok(found);
    await act(async () => found.click());
  };
  await click("Connect");
  const row = host.querySelector('[data-settings-path="chatgpt.account"]'); assert.ok(row);
  assert.equal(row.textContent, "ChatGPT" + "ChatGPT unavailable");
  assert.ok(row.querySelector('[role="alert"]')?.classList.contains("border"));
  assert.deepEqual([...row.querySelectorAll("a, button")].map(nameOf), ["Retry"]);
  assert.equal(row.querySelectorAll('[role="alert"] svg').length, 0);
  await click("Retry");
  assert.equal(starts, 2);
});
it("shows one Retry and no Connect while a held signed-out account cannot be read", () => {
  const html = renderToStaticMarkup(createElement(ChatGptAccountSettings, { port: controlledPort({ state: "unavailable", message: "Account read failed", account: { state: "expired" } }) }));
  assert.match(html, /role="alert"[^>]*>ChatGPT unavailable</u);
  assert.match(html, /aria-label="Retry"/u);
  assert.equal(html.match(/<svg/gu)?.length, 1, "only Retry draws an icon");
  assert.doesNotMatch(html, /Not connected|Account read failed|>Connect</u);
});

it("recovers through Continue after an initial read failure without restarting a pending ceremony", async () => {
  const account = ChatGptAccountStateSchema.parse({ state: "connected", name: "Exact held operator", email: "exact@example.com", expiresAt: "2099-01-01T00:00:00.000Z", planUsage: "enabled" });
  const started = ChatGptSignInStartSchema.parse({ state: "started", attemptId: "00000000-0000-4000-8000-000000000001", authorizationUrl: "https://auth.openai.com/api/accounts/authorize?state=synthetic", expiresAt: "2099-01-01T00:05:00.000Z" });
  const completion = Promise.withResolvers<ChatGptSignInCompletion>();
  let starts = 0, reads = 0;
  const queries: ChatGptAccountQueries = { chatGptAccount: async () => { reads++; if (reads === 1) throw new Error("synthetic failed read"); return chatGptStatusFixture(reads === 2 ? { state: "signed-out" } : account); },
    checkChatGptAccount: async () => chatGptStatusFixture(account),
    startChatGptSignIn: async () => { starts++; return started; },
    completeChatGptSignIn: () => completion.promise,
    cancelChatGptSignIn: async () => ({ state: "cancelled", attemptId: started.attemptId }),
    signOutChatGpt: async () => ({ state: "signed-out", remoteRevocation: "confirmed" }), testChatGptOcr: async () => ({ state: "completed", model: "Synthetic OCR" }),
  };
  const port = createServedChatGptAccountPort(queries, { open: () => ({ navigate() {}, close() {} }) });
  const button = (label: string) => {
    const found = [...host!.querySelectorAll("button")].find(node => nameOf(node) === label);
    assert.ok(found);
    return found;
  };
  try {
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    await act(async () => root?.render(createElement(ChatGptAccountSettings, { port })));
    assert.equal(port.getResource().state, "failed");
    const message = ERROR_CATALOG.CHATGPT_AUTH_UNAVAILABLE.text;
    assert.equal(host.textContent?.includes("Not connected"), false);
    assert.ok(button("Retry"));
    await act(async () => button("Retry").click());
    assert.equal(port.getResource().state, "empty");
    const recovery = button("Connect"); assert.equal(recovery.disabled, false);
    await act(async () => { recovery.click(); recovery.click(); });
    assert.equal(starts, 1); assert.equal(button("Cancel").disabled, false);
    assert.match(host.textContent ?? "", /Finish in your browser/u);
    assert.equal(host.textContent?.includes(message), false);
    await act(async () => { await port.signIn({ usePlan: true }); });
    assert.equal(starts, 1);
    await act(async () => { completion.resolve({ state: "completed", attemptId: started.attemptId, account }); });
    assert.match(host.innerHTML, /data-hover-label="Exact held operator exact@example\.com"/u);
    assert.equal(host.textContent?.includes(message), false); assert.equal(reads, 3); assert.equal(starts, 1);
  } finally { port.dispose(); }
});

for (const [code, status, actions] of [
  ["CHATGPT_ACCOUNT_EXPIRED", "Session expired", ["Reconnect"]],
  ["CHATGPT_RENEWAL_REFUSED", "Session expired", ["Reconnect", "Disconnect"]],
  ["CHATGPT_AUTH_UNAVAILABLE", "ChatGPT unavailable", ["Retry"]],
] as const)
  it(`shows one status and only ${actions.join(" and ")} for ${code} on an expired account`, async () => {
    const port = controlledPort({ state: "unavailable", code, message: ERROR_CATALOG[code].text, account: { state: "expired" } });
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    await act(async () => root?.render(createElement(ChatGptAccountSettings, { port })));
    const row = host.querySelector('[data-settings-path="chatgpt.account"]'); assert.ok(row);
    assert.equal(row.textContent, "ChatGPT" + status + (actions[0] === "Reconnect" ? "Reconnect" : ""));
    assert.deepEqual([...row.querySelectorAll("a, button")].map(nameOf), actions);
  });
for (const [snapshot, status, action] of [[{ state: "signed-out" }, "", "Connect"], [{ state: "expired" }, "Session expired", "Reconnect"]] as const)
  it(`shows the one ${snapshot.state} row with ${action}`, async () => {
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    await act(async () => root?.render(createElement(ChatGptAccountSettings, { port: controlledPort(snapshot) })));
    const row = host.querySelector('[data-settings-path="chatgpt.account"]'); assert.ok(row);
    assert.equal(row.textContent, "ChatGPT" + status + action);
    assert.deepEqual([...row.querySelectorAll("a, button")].map(nameOf), [action]);
  });
for (const [action, expected] of [["signIn", ["sign-out", "start"]], ["signOut", ["sign-out"]]] as const)
  it(`${action} on an expired account sends ${expected.join(" then ")}`, async () => {
    const sent: string[] = [];
    const unexpected = async (): Promise<never> => { throw new Error("unexpected account command"); };
    const port = createServedChatGptAccountPort({ chatGptAccount: async () => chatGptStatusFixture({ state: "expired" }),
      checkChatGptAccount: async () => chatGptStatusFixture({ state: "expired" }),
      signOutChatGpt: async () => { sent.push("sign-out"); return { state: "signed-out", remoteRevocation: "not-needed" }; },
      startChatGptSignIn: async () => { sent.push("start"); return { state: "refused", code: "CHATGPT_AUTH_BUSY", message: ERROR_CATALOG.CHATGPT_AUTH_BUSY.text }; },
      completeChatGptSignIn: unexpected, cancelChatGptSignIn: unexpected, testChatGptOcr: unexpected }, { open: () => ({ navigate() {}, close() {} }) });
    try {
      await port.refresh();
      await (action === "signIn" ? port.signIn({ usePlan: true }) : port.signOut());
      assert.deepEqual(sent, expected);
    } finally { port.dispose(); }
  });
it("keeps OCR diagnostics out of the account panel", () => {
  const html = renderToStaticMarkup(createElement(ChatGptAccountSettings, { port: controlledPort({ state: "connected", name: "Operator", email: "operator@example.com", planUsage: "enabled" }) }));
  assert.doesNotMatch(html, /Test OCR|OCR test/u);
});
it("keeps the expired sign-in text and its Sign in button", async () => {
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root?.render(createElement(ChatGptAccountSettings, { port: controlledPort({ state: "sign-in-expired" }) })));
  const row = host.querySelector('[data-settings-path="chatgpt.account"]'); assert.ok(row);
  assert.match(row.textContent ?? "", /Sign-in expired/u);
  assert.deepEqual([...row.querySelectorAll("button")].map(button => button.textContent), ["Sign in"]);
});

describe("Disconnecting the ChatGPT account", () => {
  const connected = { state: "connected", name: "Operator", email: "operator@example.com", planUsage: "enabled" } as const;
  const button = (label: string) => [...document.body.querySelectorAll("button")].find(node => nameOf(node) === label);
  it("offers Disconnect only when connected", () => {
    const render = (snapshot: ChatGptAccountSnapshot) => renderToStaticMarkup(createElement(ChatGptAccountSettings, { port: controlledPort(snapshot) }));
    assert.match(render(connected), /Disconnect/u);
    assert.doesNotMatch(render({ state: "signed-out" }), /Disconnect/u);
    assert.doesNotMatch(render({ state: "expired" }), /Disconnect/u);
  });

  it("asks once, then forgets the account and offers Connect again", async () => {
    let snapshot: ChatGptAccountSnapshot = connected, calls = 0;
    const listeners = new Set<() => void>();
    const port = controlledPort(connected, { signOut: async () => { calls++; snapshot = { state: "signed-out" }; listeners.forEach(listener => listener()); return undefined; } });
    const live: ChatGptAccountPort = { ...port, getSnapshot: () => snapshot, subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; } };
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    await act(async () => root?.render(createElement(ChatGptAccountSettings, { port: live })));
    await act(async () => button("Disconnect")?.click());
    assert.match(document.body.textContent ?? "", /Disconnect ChatGPT\?.*Assistant and OCR stop until you sign in\./u);
    assert.equal(calls, 0);
    const confirm = [...document.body.querySelectorAll("button")].filter(node => node.textContent === "Disconnect").at(-1);
    assert.ok(confirm); await act(async () => confirm.click());
    assert.equal(calls, 1);
    assert.ok(button("Connect")); assert.equal(button("Disconnect") === undefined, true);
  });

  it("cancelling the question leaves the account connected", async () => {
    let calls = 0;
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    await act(async () => root?.render(createElement(ChatGptAccountSettings, { port: controlledPort(connected, { signOut: async () => { calls++; return undefined; } }) })));
    await act(async () => button("Disconnect")?.click());
    await act(async () => button("Cancel")?.click());
    assert.equal(calls, 0); assert.ok(button("Disconnect"));
  });

  it("shows the catalog text in a notice and leaves the row connected when the disconnect fails", async () => {
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    await act(async () => root?.render(createElement(ChatGptAccountSettings, { port: controlledPort(connected, { signOut: async () => "CHATGPT_CREDENTIAL_CONFLICT" }) })));
    await act(async () => button("Disconnect")?.click());
    const confirm = [...document.body.querySelectorAll("button")].filter(node => node.textContent === "Disconnect").at(-1);
    assert.ok(confirm); await act(async () => confirm.click());
    assert.ok(document.body.textContent?.includes(ERROR_CATALOG.CHATGPT_CREDENTIAL_CONFLICT.text));
    assert.ok(button("Disconnect")); assert.equal(button("Connect") === undefined, true);
  });
});

describe("ChatGPT card states", () => {
  const connected = { state: "connected", name: "N".repeat(80), email: `${"e".repeat(80)}@example.com`, planUsage: "enabled" } as const;
  it("shows a long email in one line that cuts, with the full name and email in its title", () => {
    const html = renderToStaticMarkup(createElement(ChatGptAccountSettings, { port: controlledPort(connected) }));
    assert.ok(html.includes(`class="min-w-0 truncate" data-state="closed" data-hover-label="${connected.name} ${connected.email}">${connected.email}<`));
    assert.match(html, /min-w-0 max-w-full items-center/u);
  });

  it.each([
    ["Operator", "operator@example.com", "Operator operator@example.com"],
    ["", "operator@example.com", undefined],
  ])("shows name %j with %s on hover only when the row does not already say it", async (name, email, shown) => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root?.render(createElement(ChatGptAccountSettings, { port: controlledPort({ ...connected, name, email }) })));
    const text = [...host.querySelectorAll("span")].find(node => node.textContent === email && node.childElementCount === 0);
    assert.ok(text);
    vi.useFakeTimers();
    try {
      await act(async () => { text.dispatchEvent(new MouseEvent("pointermove", { bubbles: true })); });
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      assert.equal(document.querySelector('[role="tooltip"]')?.textContent, shown);
    } finally { vi.useRealTimers(); }
  });

  it("shows the name when the email is missing", () => {
    const html = renderToStaticMarkup(createElement(ChatGptAccountSettings, { port: controlledPort({ ...connected, name: "J", email: "" }) }));
    assert.match(html, /class="min-w-0 truncate" data-state="closed" data-hover-label="J">J</u);
  });

  it("uses the disconnect sentence in the card for a failed disconnect and keeps Disconnect as the retry", async () => {
    host = document.createElement("div"); document.body.append(host); root = createRoot(host);
    await act(async () => root?.render(createElement(ChatGptAccountSettings, { port: controlledPort(connected, { signOut: async () => "CHATGPT_AUTH_UNAVAILABLE" }) })));
    await act(async () => [...document.body.querySelectorAll("button")].find(node => nameOf(node) === "Disconnect")?.click());
    const confirm = [...document.body.querySelectorAll("button")].filter(node => node.textContent === "Disconnect").at(-1);
    assert.ok(confirm); await act(async () => confirm.click());
    const text = document.body.textContent ?? "";
    assert.ok(text.includes(ERROR_CATALOG.CHATGPT_DISCONNECT_FAILED.text));
    assert.equal(text.includes("sign-in"), false);
    assert.ok([...document.body.querySelectorAll("button")].some(node => nameOf(node) === "Disconnect"));
  });

  it("sizes the loading skeleton as the one status row", () => {
    vi.useFakeTimers();
    try {
      host = document.createElement("div"); document.body.append(host); root = createRoot(host);
      act(() => root?.render(createElement(ChatGptAccountSettings, { port: controlledPort({ state: "loading" }) })));
      act(() => { vi.advanceTimersByTime(2000); });
      assert.equal(host.querySelectorAll(".ds-result-row").length, 1);
    } finally { vi.useRealTimers(); }
  });
});

describe("Assistant connection row", () => {
  const connected = { state: "connected", name: "Operator", email: "operator@example.com", planUsage: "enabled" } as const;
  async function mountAccess(access: AssistantAccessView, choose: (mode: AssistantAccessView["mode"]) => Promise<void>, snapshot: ChatGptAccountSnapshot = connected) {
    const port: ChatGptAccountPort = { ...controlledPort(snapshot), getAssistantAccess: () => access, chooseAssistantAccess: choose };
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root?.render(createElement(ToastProvider, { children: createElement(ChatGptAccountSettings, { port }) })));
    return host;
  }
  const pick = async (value: AssistantAccessView["mode"]) => {
    const option = host?.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`);
    assert.ok(option);
    await act(async () => option.click());
  };

  it("makes each row its own child of the group, so every row gets the same line", async () => {
    const mounted = await mountAccess({ mode: "api-key", apiKeyAvailable: true }, () => Promise.resolve());
    const group = mounted.querySelector('[role="group"]');
    assert.ok(group);
    assert.deepEqual([...group.children].map(row => row.querySelectorAll(".ds-result-row").length), [1, 1]);
    assert.equal(group.querySelectorAll(".ds-field-description").length, 0);
  });

  it.each([
    ["subscription", "api-key", true],
    ["api-key", "subscription", false],
  ] as const)("saves %s and says that it ends at a restart only when it does", async (choice, before, ends) => {
    const sent: string[] = [];
    const reply = Promise.withResolvers<void>();
    const mounted = await mountAccess({ mode: before, apiKeyAvailable: true }, mode => {
      sent.push(mode);
      return reply.promise;
    });
    assert.doesNotMatch(mounted.textContent ?? "", /restart/u);
    const input = mounted.querySelector<HTMLInputElement>(`input[value="${choice}"]`);
    assert.ok(input);
    input.focus();
    await pick(choice);
    assert.equal(input.getAttribute("aria-busy"), "true");
    await pick(before);
    assert.equal(input.checked, true);
    assert.deepEqual(sent, [choice]);
    await act(async () => reply.resolve());
    assert.ok(document.activeElement === input);
    assert.equal(input.getAttribute("aria-busy"), "false");
    assert.deepEqual(sent, [choice]);
    assert.match(document.body.textContent ?? "", ends ? /Connection saved until Relay restarts/u : /Saved Connection/u);
    assert.equal(document.body.textContent?.includes("until Relay restarts"), ends);
  });

  it("puts Disconnect last when the plan offers Connect too", async () => {
    const mounted = await mountAccess({ mode: "subscription", apiKeyAvailable: true }, () => Promise.resolve(), { ...connected, planUsage: "disabled" });
    assert.deepEqual([...mounted.querySelectorAll("button")].map(nameOf), ["Connect", "Disconnect"]);
  });

  it("announces a choice it could not confirm and keeps the served one", async () => {
    const mounted = await mountAccess({ mode: "subscription", apiKeyAvailable: true }, () => Promise.reject(new Error("synthetic lost answer")));
    await pick("api-key");
    assert.equal(mounted.querySelector('[role="alert"]')?.textContent, "Could not confirm the change");
    assert.equal(mounted.querySelector<HTMLInputElement>('input[value="subscription"]')?.checked, true);
    assert.doesNotMatch(document.body.textContent ?? "", /Saved Connection/u);
  });

  it("offers both choices with Subscription checked when no key is saved", async () => {
    const mounted = await mountAccess({ mode: "subscription", apiKeyAvailable: false }, () => Promise.resolve());
    const choices = [...mounted.querySelectorAll<HTMLInputElement>('input[type="radio"]')].map(({ value, checked, disabled }) => ({ value, checked, disabled }));
    assert.deepEqual(choices, [{ value: "subscription", checked: true, disabled: false }, { value: "api-key", checked: false, disabled: false }]);
  });

  it("says in the Disconnect question that this copy cannot renew the session", async () => {
    const refused = { state: "unavailable", code: "CHATGPT_RENEWAL_REFUSED", message: ERROR_CATALOG.CHATGPT_RENEWAL_REFUSED.text, account: { state: "expired" } } as const;
    const mounted = await mountAccess({ mode: "subscription", apiKeyAvailable: true }, () => Promise.resolve(), refused);
    assert.doesNotMatch(mounted.textContent ?? "", /copy/u);
    const disconnect = [...mounted.querySelectorAll("button")].find(node => nameOf(node) === "Disconnect");
    assert.ok(disconnect);
    await act(async () => disconnect.click());
    assert.match(document.querySelector('[role="dialog"], [role="alertdialog"]')?.textContent ?? "", /This copy cannot renew the expired session\./u);
  });
});

it.each(["Connect", "Cancel"])("only reads status on Retry after losing %s and its readback", async action => {
  let cancellations = 0;
  let starts = 0, reads = 0;
  const port = createServedChatGptAccountPort({
    chatGptAccount: async () => {
      reads++;
      if (reads === 2 && action === "Cancel") return chatGptStatusFixture({
        state: "signing-in", account: { state: "signed-out" }, attemptId: "00000000-0000-4000-8000-000000000001",
        authorizationUrl: "https://auth.openai.com/api/accounts/authorize?state=synthetic", expiresAt: "2099-01-01T00:05:00.000Z",
      });
      if (reads === 2 || reads === 3) throw new Error("offline");
      return chatGptStatusFixture({ state: "signed-out" });
    },
    startChatGptSignIn: async () => {
      starts++;
      throw new Error("lost");
    },
    checkChatGptAccount: async () => { throw new Error("unexpected"); },
    completeChatGptSignIn: async () => { throw new Error("unexpected"); },
    cancelChatGptSignIn: async () => {
      cancellations++;
      throw new Error("lost");
    },
    signOutChatGpt: async () => { throw new Error("unexpected"); },
    testChatGptOcr: async () => { throw new Error("unexpected"); },
  }, { open: () => ({ navigate() {}, close() {} }) });
  try {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root?.render(createElement(ChatGptAccountSettings, { port })));
    for (const label of ["Connect", action === "Cancel" ? "Cancel" : "Retry", "Retry"]) {
      const button: HTMLButtonElement | undefined = [...host.querySelectorAll<HTMLButtonElement>("button")].find(node => nameOf(node) === label);
      assert.ok(button);
      await act(async () => button.click());
      if (label === "Cancel") {
        assert.ok(!host.querySelector('button[aria-label="Cancel"]'));
        await act(async () => port.cancelSignIn());
      }
    }
    assert.equal(cancellations, action === "Cancel" ? 1 : 0);
    assert.equal(reads, 4);
    assert.equal(starts, 1);
    assert.equal(port.getSnapshot().state, "signed-out");
  } finally { port.dispose(); }
});
