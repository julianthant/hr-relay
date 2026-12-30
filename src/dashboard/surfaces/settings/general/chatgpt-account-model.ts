import { CHATGPT_ACCOUNT_READ_DEADLINE_MS, readWithDeadline } from "../../../client/read-deadline.js";
import type { ChatGptAccountQueries } from "../../../client/queries/chatgpt-account-queries.js";
import { ChatGptAuthorizationUrlSchema, type AssistantAccessView, type AssistantKeyChange, type ChatGptAccountState, type ChatGptAccountView } from "../../../../models/dashboard/chatgpt-account.js";
import { ERROR_CATALOG, type ErrorCatalogCode } from "../../../../models/failures/error-catalog.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { createContext, useSyncExternalStore } from "react";
import { cancelAccountSignIn, signInAccount, signOutAccount } from "./chatgpt-account-commands.js";
import { refreshAccount } from "./chatgpt-account-reads.js";
import { closePopup, notifyAccount, UNAVAILABLE, type ServedAccount } from "./chatgpt-account-served.js";

export type ChatGptAccountSnapshot =
  | { readonly state: "loading" }
  | { readonly state: "signed-out" }
  | { readonly state: "expired" | "sign-in-expired" }
  | { readonly state: "signing-in"; readonly attemptId: string; readonly expiresAt: string; readonly authorizationUrl?: string }
  | { readonly state: "unavailable"; readonly message: string; readonly code?: ErrorCatalogCode; readonly account?: ChatGptAccountView }
  | { readonly state: "connected"; readonly name: string; readonly email: string;
      readonly expiresAt?: string; readonly planUsage: "enabled" | "disabled" | "limit-reached" };

export interface ChatGptAccountPort {
  readonly getResource?: () => ChatGptAccountResource;
  readonly getAssistantAccess?: () => AssistantAccessView | undefined;
  readonly chooseAssistantAccess?: (mode: AssistantAccessView["mode"]) => Promise<void>;
  readonly changeAssistantKey?: (change: AssistantKeyChange) => Promise<void>;
  readonly getChecking?: () => boolean;
  readonly refresh?: () => Promise<void>;
  readonly mode: "preview" | "live";
  readonly getSnapshot: () => ChatGptAccountSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly signIn: (input: { readonly usePlan: boolean }) => Promise<void>;
  readonly cancelSignIn: () => Promise<void>;
  readonly signOut: () => Promise<ErrorCatalogCode | undefined>;
}

export const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";
export const ASSISTANT_API_KEY_UNAVAILABLE = "No usable API key file.";

export function createPreviewChatGptAccountPort(): ChatGptAccountPort {
  let snapshot: ChatGptAccountSnapshot = { state: "signed-out" };
  const listeners = new Set<() => void>();
  const publish = (next: ChatGptAccountSnapshot) => {
    snapshot = next;
    for (const listener of listeners) listener();
  };
  return {
    mode: "preview",
    getSnapshot: () => snapshot,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    signIn: ({ usePlan }) => {
      publish({ state: "connected", name: "Jordan Lee", email: "jordan.lee@example.com", planUsage: usePlan ? "enabled" : "disabled" });
      return Promise.resolve();
    },
    cancelSignIn: () => { publish({ state: "signed-out" }); return Promise.resolve(); },
    signOut: () => { publish({ state: "signed-out" }); return Promise.resolve(undefined); },
  };
}

export const PREVIEW_CHATGPT_ACCOUNT = createPreviewChatGptAccountPort();
export const ChatGptAccountContext = createContext<ChatGptAccountPort>(PREVIEW_CHATGPT_ACCOUNT);

const readOnlySubscription = (): (() => void) => () => undefined;

export function useChatGptAccount(port: ChatGptAccountPort, enabled = true): ChatGptAccountSnapshot {
  return useSyncExternalStore(enabled ? port.subscribe : readOnlySubscription, port.getSnapshot, port.getSnapshot);
}

export function useAccountChecking(port: ChatGptAccountPort, enabled: boolean): boolean {
  const read = () => port.getChecking?.() ?? false;
  return useSyncExternalStore(enabled ? port.subscribe : readOnlySubscription, read, read);
}

export function useAssistantAccess(port: ChatGptAccountPort, enabled = true): AssistantAccessView | undefined {
  const read = port.getAssistantAccess ?? (() => undefined);
  return useSyncExternalStore(enabled ? port.subscribe : readOnlySubscription, read, read);
}

export type ChatGptAccountResource =
  | { readonly state: "loading"; readonly attemptId?: string }
  | { readonly state: "loaded" | "empty"; readonly account: ChatGptAccountState }
  | { readonly state: "failed" | "refused" | "uncertain"; readonly code: ErrorCatalogCode; readonly account?: ChatGptAccountView };
export interface ChatGptAuthorizationWindow { navigate(url: string): void; close(): void }
export function openChatGptAuthorizationWindow(): ChatGptAuthorizationWindow | undefined {
  const popup = window.open("about:blank", "_blank");
  if (popup === null) return undefined;
  try { popup.opener = null; }
  catch { popup.close(); throw new Error(ERROR_CATALOG.CHATGPT_AUTH_UNAVAILABLE.text); }
  return { navigate: url => { popup.location.replace(ChatGptAuthorizationUrlSchema.parse(url)); }, close: () => popup.close() };
}

function createAssistantAccessState(client: ChatGptAccountQueries, active: () => boolean, notify: () => void) {
  let view: AssistantAccessView | undefined, version = 0, saving = false;
  const publish = (value: AssistantAccessView | undefined) => {
    const same = value?.mode === view?.mode && value?.apiKeyAvailable === view?.apiKeyAvailable && value?.apiKeyProblem === view?.apiKeyProblem;
    if (!active() || same) return;
    view = value;
    notify();
  };
  const queryStatus = async (signal?: AbortSignal) => {
    const started = version;
    const status = await readWithDeadline(() => client.chatGptAccount(), UNAVAILABLE, CHATGPT_ACCOUNT_READ_DEADLINE_MS, signal);
    if (!saving && started === version) publish(status.assistantAccess);
    return status;
  };
  const change = async (request: (() => Promise<AssistantAccessView>) | undefined) => {
    if (!active() || saving || request === undefined) throw new Error("assistant-access-save-unavailable");
    saving = true;
    version++;
    try { publish(await request()); }
    finally { saving = false; version++; }
  };
  const chooseAssistantAccess = async (mode: AssistantAccessView["mode"]) => {
    const expectedMode = view?.mode;
    if (mode === expectedMode) return;
    await change(expectedMode === undefined || client.setAssistantAccess === undefined ? undefined : client.setAssistantAccess.bind(client, { mode, expectedMode }));
  };
  const changeAssistantKey = (key: AssistantKeyChange) => change(client.changeAssistantKey?.bind(client, key));
  return { queryStatus, getAssistantAccess: () => view, chooseAssistantAccess, changeAssistantKey };
}

function expiryTimer(): ServedAccount["expiry"] {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (run, delayMs) => {
    clearTimeout(timer);
    if (run !== undefined) timer = setTimeout(run, delayMs);
  };
}

export function createServedChatGptAccountPort(client: ChatGptAccountQueries, options: {
  readonly open?: () => ChatGptAuthorizationWindow | undefined;
  readonly nowMs?: () => number;
} = {}): ChatGptAccountPort & { refresh(): Promise<void>; dispose(): void; getResource(): ChatGptAccountResource; getChecking(): boolean } {
  const refresh = (): Promise<void> => refreshAccount(m);
  const { queryStatus, ...assistantAccess } = createAssistantAccessState(client, () => !m.disposed, () => notifyAccount(m));
  const m: ServedAccount = { client, open: () => (options.open ?? openChatGptAuthorizationWindow)(), nowMs: options.nowMs ?? (() => systemClock.nowMs()), expiry: expiryTimer(), queryStatus, refresh,
    listeners: new Set(), snapshot: { state: "loading" }, resource: { state: "loading" }, epoch: 0 };
  return {
    mode: "live", getSnapshot: () => m.snapshot, getResource: (): ChatGptAccountResource => m.resource.state === "loaded" && (m.busy || m.refreshing !== undefined) ? { state: "loading" } : m.resource,
    getChecking: () => m.checking === m.epoch, ...assistantAccess,
    subscribe: listener => {
      m.listeners.add(listener);
      if (!m.loaded && !m.busy && m.listeners.size === 1) {
        m.loaded = true;
        void refresh();
      }
      return () => { m.listeners.delete(listener); };
    },
    refresh,
    dispose: () => {
      m.disposed = true;
      ++m.epoch;
      m.controller?.abort();
      closePopup(m);
      m.expiry();
      m.listeners.clear();
    },
    signIn: input => signInAccount(m, input),
    signOut: () => signOutAccount(m),
    cancelSignIn: () => cancelAccountSignIn(m),
  };
}
