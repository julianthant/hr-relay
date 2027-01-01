import { CHATGPT_ACCOUNT_READ_DEADLINE_MS, readWithDeadline } from "../../../client/read-deadline.js";
import type { ChatGptAccountQueries } from "../../../client/queries/chatgpt-account-queries.js";
import { ChatGptAuthorizationUrlSchema, type AssistantAccessView, type AssistantKeyChange, type ChatGptAccountState, type ChatGptAccountView } from "../../../../models/dashboard/chatgpt-account.js";
import { ERROR_CATALOG, type ErrorCatalogCode } from "../../../../models/failures/error-catalog.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { createContext, useSyncExternalStore } from "react";
import { cancelAccountSignIn, signInAccount, signOutAccount } from "./chatgpt-account-commands.js";
import { refreshAccount } from "./chatgpt-account-reads.js";
import { closePopup, notifyAccount, refreshExpiredAccount, UNAVAILABLE, type ServedAccount } from "./chatgpt-account-served.js";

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
  readonly getAssistantNowMs?: () => number;
  readonly getAssistantAccountBinding?: () => ChatGptAccountSnapshot;
  readonly getAssistantAccess?: () => AssistantAccessView | undefined;
  readonly getAssistantKeyRevision?: () => number;
  readonly chooseAssistantAccess?: (mode: AssistantAccessView["mode"]) => Promise<void>;
  readonly changeAssistantKey?: (change: AssistantKeyChange) => Promise<void>;
  readonly getChecking?: () => boolean;
  readonly getAuthCheckRequired?: () => boolean;
  readonly refresh?: () => Promise<void>;
  readonly mode: "preview" | "live";
  readonly getSnapshot: () => ChatGptAccountSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly subscribeForeground?: ChatGptAccountPort["subscribe"];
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

export function useChatGptAccount(port: ChatGptAccountPort, enabled = true, foreground = enabled): ChatGptAccountSnapshot {
  const subscribe = foreground ? port.subscribeForeground ?? port.subscribe : port.subscribe;
  return useSyncExternalStore(enabled ? subscribe : readOnlySubscription, port.getSnapshot, port.getSnapshot);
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
  let view: AssistantAccessView | undefined, version = 0, saving = false, keyRevision = 0;
  const publish = (value: AssistantAccessView | undefined, keySaved = false) => {
    const same = value?.mode === view?.mode && value?.apiKeyAvailable === view?.apiKeyAvailable && value?.apiKeyProblem === view?.apiKeyProblem;
    if (!active() || same && !keySaved) return;
    if (!same) view = value;
    if (keySaved) keyRevision++;
    notify();
  };
  const queryStatus = async (signal?: AbortSignal) => {
    const started = version;
    const status = await readWithDeadline(() => client.chatGptAccount(), UNAVAILABLE, CHATGPT_ACCOUNT_READ_DEADLINE_MS, signal);
    if (!saving && started === version) publish(status.assistantAccess);
    return status;
  };
  const change = async (request: (() => Promise<AssistantAccessView>) | undefined, keySaved = false) => {
    if (!active() || saving || request === undefined) throw new Error("assistant-access-save-unavailable");
    saving = true;
    version++;
    try { publish(await request(), keySaved); }
    finally { saving = false; version++; }
  };
  const chooseAssistantAccess = async (mode: AssistantAccessView["mode"]) => {
    const expectedMode = view?.mode;
    if (mode === expectedMode) return;
    await change(expectedMode === undefined || client.setAssistantAccess === undefined ? undefined : client.setAssistantAccess.bind(client, { mode, expectedMode }));
  };
  const changeAssistantKey = (key: AssistantKeyChange) => change(client.changeAssistantKey?.bind(client, key), key.action === "save");
  return { queryStatus, getAssistantAccess: () => view, getAssistantKeyRevision: () => keyRevision, chooseAssistantAccess, changeAssistantKey };
}

function expiryTimer(): ServedAccount["expiry"] {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (run, delayMs) => {
    clearTimeout(timer);
    if (run !== undefined) timer = setTimeout(run, delayMs);
  };
}

function createAccountSubscriptions(m: ServedAccount) {
  const foregrounds = new Set<() => void>();
  const refreshExpiry = () => refreshExpiredAccount(m);
  const subscribe = (listener: () => void) => {
    if (m.disposed) return () => undefined;
    m.listeners.add(listener);
    if (!m.loaded && !m.busy && m.listeners.size === 1) {
      m.loaded = true;
      void m.refresh();
    }
    return () => { m.listeners.delete(listener); };
  };
  const stopForeground = () => { globalThis.document?.removeEventListener("visibilitychange", refreshExpiry); };
  const subscribeForeground = (listener: () => void) => {
    if (m.disposed) return () => undefined;
    const stop = subscribe(listener);
    foregrounds.add(stop);
    if (foregrounds.size === 1) globalThis.document?.addEventListener("visibilitychange", refreshExpiry);
    m.foreground = true;
    refreshExpiry();
    return () => {
      if (!foregrounds.delete(stop)) return;
      stop();
      if (foregrounds.size !== 0) return;
      m.foreground = false;
      stopForeground();
    };
  };
  return { subscribe, subscribeForeground, stopForeground };
}

export function createServedChatGptAccountPort(client: ChatGptAccountQueries, options: {
  readonly open?: () => ChatGptAuthorizationWindow | undefined;
  readonly nowMs?: () => number;
} = {}): ChatGptAccountPort & { refresh(): Promise<void>; dispose(): void; getResource(): ChatGptAccountResource; getChecking(): boolean;
      subscribeForeground: NonNullable<ChatGptAccountPort["subscribeForeground"]> } {
  const refresh = (): Promise<void> => refreshAccount(m);
  const { queryStatus, ...assistantAccess } = createAssistantAccessState(client, () => !m.disposed, () => notifyAccount(m));
  const m: ServedAccount = { client, open: () => (options.open ?? openChatGptAuthorizationWindow)(), nowMs: options.nowMs ?? (() => systemClock.nowMs()), expiry: expiryTimer(), queryStatus, refresh,
    listeners: new Set(), snapshot: { state: "loading" }, resource: { state: "loading" }, epoch: 0 };
  const { stopForeground, ...subscriptions } = createAccountSubscriptions(m);
  return {
    ...subscriptions,
    mode: "live", getSnapshot: () => m.snapshot, getResource: (): ChatGptAccountResource => m.resource.state === "loaded" && (m.busy || m.refreshing !== undefined) ? { state: "loading" } : m.resource,
    getAssistantNowMs: m.nowMs,
    getChecking: () => m.checking === m.epoch || m.expiryCheck === "owed",
    getAssistantAccountBinding: () => m.expiryBinding ?? m.snapshot, getAuthCheckRequired: () => m.authCheckRequired === true, ...assistantAccess,
    refresh,
    dispose: () => {
      m.disposed = true;
      ++m.epoch;
      m.controller?.abort();
      closePopup(m);
      m.expiry();
      stopForeground();
      m.listeners.clear();
    },
    signIn: input => signInAccount(m, input),
    signOut: () => signOutAccount(m),
    cancelSignIn: () => cancelAccountSignIn(m),
  };
}
