import { CHATGPT_ACCOUNT_READ_DEADLINE_MS, CHATGPT_COMPLETION_READ_DEADLINE_MS, readWithDeadline } from "../../../client/read-deadline.js";
import type { ChatGptAccountQueries } from "../../../client/queries/chatgpt-account-queries.js";
import { ChatGptAuthorizationUrlSchema, type ChatGptAccountState, type ChatGptAccountStatus, type ChatGptAccountView, type ChatGptSignInCompletion } from "../../../../models/dashboard/chatgpt-account.js";
import type { AssistantAccessView } from "../../../../models/dashboard/assistant/shared.js";
import { ERROR_CATALOG, type ErrorCatalogCode } from "../../../../models/failures/error-catalog.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { createContext, useSyncExternalStore } from "react";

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
  /** True from the start of an account read until its guarded check settles; subscribers are told of both. */
  readonly getChecking?: () => boolean;
  readonly refresh?: () => Promise<void>;
  readonly mode: "preview" | "live";
  readonly getSnapshot: () => ChatGptAccountSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly signIn: (input: { readonly usePlan: boolean }) => Promise<void>;
  readonly cancelSignIn: () => Promise<void>;
  /** Resolves to the catalog code of a refused or failed disconnect, and to undefined once the account is forgotten. */
  readonly signOut: () => Promise<ErrorCatalogCode | undefined>;
}

export const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";
export const ASSISTANT_API_KEY_UNAVAILABLE = "No usable API key file.";

/** Preview identity stays in memory; OAuth tokens belong to the backend adapter. */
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

export function useChatGptAccount(port: ChatGptAccountPort): ChatGptAccountSnapshot {
  return useSyncExternalStore(port.subscribe, port.getSnapshot, port.getSnapshot);
}

export function useAssistantAccess(port: ChatGptAccountPort): AssistantAccessView | undefined {
  const read = port.getAssistantAccess ?? (() => undefined);
  return useSyncExternalStore(port.subscribe, read, read);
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
    if (!active() || value?.mode === view?.mode && value?.apiKeyAvailable === view?.apiKeyAvailable) return;
    view = value;
    notify();
  };
  const queryStatus = async (signal?: AbortSignal) => {
    const started = version;
    const status = await readWithDeadline(() => client.chatGptAccount(), "CHATGPT_AUTH_UNAVAILABLE", CHATGPT_ACCOUNT_READ_DEADLINE_MS, signal);
    if (!saving && started === version) publish(status.assistantAccess);
    return status;
  };
  const chooseAssistantAccess = async (mode: AssistantAccessView["mode"]) => {
    if (!active() || saving || view === undefined || client.setAssistantAccess === undefined) throw new Error("assistant-access-save-unavailable");
    if (mode === view.mode) return;
    saving = true;
    version++;
    try {
      publish(await client.setAssistantAccess({ mode, expectedMode: view.mode }));
    } finally { saving = false; version++; }
  };
  return { queryStatus, getAssistantAccess: () => view, chooseAssistantAccess };
}

export function createServedChatGptAccountPort(client: ChatGptAccountQueries, options: {
  readonly open?: () => ChatGptAuthorizationWindow | undefined;
  readonly nowMs?: () => number;
} = {}): ChatGptAccountPort & { refresh(): Promise<void>; dispose(): void; getResource(): ChatGptAccountResource; getChecking(): boolean } {
  let snapshot: ChatGptAccountSnapshot = { state: "loading" };
  let resource: ChatGptAccountResource = { state: "loading" };
  let epoch = 0, disposed = false, busy = false, loaded = false;
  let cancelling: number | undefined, checking: number | undefined;
  let ownedPopup: ChatGptAuthorizationWindow | undefined;
  let refreshing: Promise<void> | undefined;
  let completionController: AbortController | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  const nowMs = options.nowMs ?? (() => systemClock.nowMs()), { queryStatus, ...assistantAccess } = createAssistantAccessState(client, () => !disposed, () => notify());
  const queryAccount = async () => (await queryStatus()).account;
  const current = (request: number) => !disposed && request === epoch;
  /** Reads the stored account, then has the guarded check renew or forget it unless it is signed out or signing in. */
  const checkedStatus = async (request: number, signal: AbortSignal): Promise<ChatGptAccountStatus> => {
    const read = await queryStatus(signal);
    if (!current(request) || read.account.state === "signed-out" || read.account.state === "signing-in") return read;
    return readWithDeadline(check => client.checkChatGptAccount(check), "CHATGPT_AUTH_UNAVAILABLE", CHATGPT_ACCOUNT_READ_DEADLINE_MS, signal);
  };
  const notify = () => { for (const listener of listeners) listener(); };
  const problem = (state: "failed" | "refused" | "uncertain", code: ErrorCatalogCode, account: ChatGptAccountView | undefined = "account" in resource ? resource.account : undefined) => {
    clearTimeout(expiryTimer);
    resource = { state, code, ...(account === undefined ? {} : { account }) };
    snapshot = { state: "unavailable", code, message: ERROR_CATALOG[code].text, ...(account === undefined ? {} : { account }) };
    if (account?.state === "signing-in") scheduleSignInExpiry(account.expiresAt, epoch);
    notify();
  };
  const closePopup = () => {
    const popup = ownedPopup;
    ownedPopup = undefined;
    try { popup?.close(); }
    catch { if (!disposed) problem("failed", "CHATGPT_AUTH_UNAVAILABLE"); }
  };
  const expireSignIn = () => {
    ++epoch;
    completionController?.abort();
    busy = false;
    cancelling = undefined;
    refreshing = undefined;
    clearTimeout(expiryTimer);
    resource = { state: "refused", code: "CHATGPT_AUTH_EXPIRED" };
    snapshot = { state: "sign-in-expired" };
    closePopup();
    notify();
  };
  const scheduleSignInExpiry = (expiresAt: string, request: number) => {
    clearTimeout(expiryTimer);
    expiryTimer = setTimeout(() => { if (current(request)) expireSignIn(); }, Math.min(2_147_483_647, Math.max(0, Date.parse(expiresAt) - nowMs())));
  };
  const signingIn = (attempt: { attemptId: string; expiresAt: string; authorizationUrl?: string }, request: number) => {
    resource = { state: "loading", attemptId: attempt.attemptId };
    snapshot = { state: "signing-in", ...attempt };
    scheduleSignInExpiry(attempt.expiresAt, request);
    notify();
  };
  const accept = (account: ChatGptAccountState) => {
    clearTimeout(expiryTimer);
    if (account.state === "unavailable") { problem("failed", account.code, account); return; }
    resource = { state: account.state === "signed-out" ? "empty" : "loaded", account };
    snapshot = account.state === "connected" && Date.parse(account.expiresAt) <= nowMs() ? { state: "expired" } : account;
    if (account.state === "connected" && snapshot.state === "connected") {
      expiryTimer = setTimeout(() => { void refresh(); }, Math.min(2_147_483_647, Date.parse(account.expiresAt) - nowMs()));
    }
    notify();
  };
  const acceptChecked = (account: ChatGptAccountState, { failureCode }: ChatGptAccountStatus["connection"]) => {
    if (failureCode !== null && (account.state === "expired" || account.state === "connected" && account.planUsage === "enabled")) problem("failed", failureCode, account);
    else accept(account);
  };
  const reconcileProblem = async (request: number, code: ErrorCatalogCode = "CHATGPT_AUTH_UNAVAILABLE", state: "uncertain" | "refused" = "uncertain") => {
    if (!current(request)) return;
    try {
      const account = await queryAccount();
      if (current(request)) {
        problem(state, code, account);
      }
    } catch { if (current(request)) problem(state, code); }
  };
  const shownState = () => snapshot.state === "unavailable" ? snapshot.account?.state : snapshot.state;
  const requestSignOut = () => readWithDeadline(signal => client.signOutChatGpt(signal), "CHATGPT_AUTH_UNAVAILABLE");
  const reread = async (request: number) => {
    try {
      const account = await queryAccount();
      if (current(request) && account.state !== "signing-in") accept(account);
    } catch { /* the failure code is already being reported; the row keeps the account it showed */ }
  };
  /** A confirmed receipt ends the sign-in deadline; a check that then fails leaves the saved account to a Retry. */
  const checkCompleted = async (request: number) => {
    clearTimeout(expiryTimer);
    const controller = new AbortController();
    completionController = controller;
    checking = request; resource = { state: "loading" }; snapshot = { state: "loading" }; notify();
    try {
      const { account, connection } = await checkedStatus(request, controller.signal);
      if (!current(request)) return;
      if (account.state === "signing-in") problem("refused", "CHATGPT_AUTH_CANCELLED", account);
      else acceptChecked(account, connection);
    } catch { if (current(request)) problem("failed", "CHATGPT_AUTH_UNAVAILABLE"); }
    finally { if (checking === request) checking = undefined; if (completionController === controller) completionController = undefined; if (current(request)) notify(); }
  };
  const complete = async (attemptId: string, expiresAt: string, request: number) => {
    completionController?.abort();
    let completed = false;
    let controller: AbortController | undefined;
    const recheck = () => { controller?.abort(); };
    const visible = () => { if (document.visibilityState === "visible") recheck(); };
    window.addEventListener("focus", recheck);
    document.addEventListener("visibilitychange", visible);
    try {
      while (current(request)) {
        if (Date.parse(expiresAt) <= nowMs()) { expireSignIn(); return; }
        controller = new AbortController();
        completionController = controller;
        try {
          const result: ChatGptSignInCompletion = await readWithDeadline(signal => client.completeChatGptSignIn(attemptId, signal), "CHATGPT_AUTH_UNAVAILABLE", Math.min(2_147_483_647, Math.max(CHATGPT_COMPLETION_READ_DEADLINE_MS, Date.parse(expiresAt) - nowMs())), controller.signal);
          if (!current(request)) return;
          if (result.state === "completed") { completed = true; break; }
          if (result.state === "uncertain") await reconcileProblem(request, result.code);
          else if (result.code === "CHATGPT_AUTH_EXPIRED") expireSignIn();
          else problem("refused", result.code);
          return;
        }
        catch {
          if (controller.signal.aborted) continue;
          await reconcileProblem(request);
          if (!current(request)) return;
          scheduleSignInExpiry(expiresAt, request);
          const signal = controller.signal;
          if (!signal.aborted) await new Promise<void>(resolve => { signal.addEventListener("abort", () => resolve(), { once: true }); });
        }
      }
    } finally {
      window.removeEventListener("focus", recheck);
      document.removeEventListener("visibilitychange", visible);
      if (completionController === controller) completionController = undefined;
    }
    if (completed && current(request)) await checkCompleted(request);
  };
  async function readAccount(): Promise<void> {
    const request = ++epoch;
    completionController?.abort();
    const controller = new AbortController();
    completionController = controller;
    busy = true; checking = request; notify();
    try {
      const { account, connection } = await checkedStatus(request, controller.signal);
      if (!current(request)) return;
      loaded = true;
      if (account.state === "signing-in") {
        checking = undefined;
        const authorizationUrl = account.authorizationUrl;
        signingIn({ attemptId: account.attemptId, expiresAt: account.expiresAt, ...(authorizationUrl === undefined ? {} : { authorizationUrl }) }, request);
        await complete(account.attemptId, account.expiresAt, request);
      } else acceptChecked(account, connection);
    } catch { if (current(request)) problem("failed", "CHATGPT_AUTH_UNAVAILABLE"); }
    finally { if (current(request)) { busy = false; checking = undefined; notify(); } }
  }
  function refresh(): Promise<void> {
    if (refreshing !== undefined) return refreshing;
    const reading = readAccount().finally(() => { if (refreshing === reading) { refreshing = undefined; notify(); } });
    refreshing = reading;
    return reading;
  }
  return {
    mode: "live", getSnapshot: () => snapshot, getResource: (): ChatGptAccountResource => resource.state === "loaded" && (busy || refreshing !== undefined) ? { state: "loading" } : resource,
    getChecking: () => checking === epoch, ...assistantAccess,
    subscribe: listener => {
      listeners.add(listener);
      if (!loaded && !busy && listeners.size === 1) { loaded = true; void refresh(); }
      return () => { listeners.delete(listener); };
    },
    refresh,
    dispose: () => { disposed = true; ++epoch; completionController?.abort(); closePopup(); clearTimeout(expiryTimer); listeners.clear(); },
    signIn: async input => {
      if (disposed || busy || resource.state === "loading") return;
      let popup: ChatGptAuthorizationWindow | undefined;
      try { popup = (options.open ?? openChatGptAuthorizationWindow)(); }
      catch { problem("refused", "CHATGPT_AUTH_UNAVAILABLE"); return; }
      if (popup === undefined) { problem("refused", "CHATGPT_AUTH_UNAVAILABLE"); return; }
      ownedPopup = popup;
      const reconnecting = shownState() === "expired";
      clearTimeout(expiryTimer);
      busy = true; notify();
      const request = ++epoch;
      try {
        // Reconnect: the expired account is forgotten first; the popup above already holds the click.
        if (reconnecting) {
          const ended = await requestSignOut();
          if (!current(request)) return;
          if (ended.state !== "signed-out") { await reconcileProblem(request, ended.code, ended.state); return; }
          accept({ state: "signed-out" });
        }
        const result = await client.startChatGptSignIn(input);
        if (!current(request)) return;
        if (result.state === "refused") { problem("refused", result.code); return; }
        if (result.state === "uncertain") { await reconcileProblem(request, result.code); return; }
        try { popup.navigate(ChatGptAuthorizationUrlSchema.parse(result.authorizationUrl)); }
        catch {
          const cancelled = await client.cancelChatGptSignIn(result.attemptId);
          if (current(request)) {
            if (cancelled.state === "cancelled") problem("refused", "CHATGPT_AUTH_CANCELLED");
            else await reconcileProblem(request);
          }
          return;
        }
        signingIn({ attemptId: result.attemptId, expiresAt: result.expiresAt, authorizationUrl: result.authorizationUrl }, request);
        await complete(result.attemptId, result.expiresAt, request);
      } catch { await reconcileProblem(request); }
      finally { if (ownedPopup === popup) closePopup(); if (current(request)) { busy = false; notify(); } }
    },
    signOut: async () => {
      if (disposed || busy || shownState() !== "connected" && shownState() !== "expired") return undefined;
      const request = ++epoch;
      busy = true; notify();
      try {
        const result = await requestSignOut();
        if (!current(request)) return undefined;
        if (result.state === "signed-out") { accept({ state: "signed-out" }); return undefined; }
        // The account stays as it was shown; only an uncertain outcome is re-read so the row cannot lie.
        if (result.state === "uncertain") await reread(request);
        return result.code;
      } catch {
        await reread(request);
        return "CHATGPT_AUTH_UNAVAILABLE";
      } finally { if (current(request)) { busy = false; notify(); } }
    },
    cancelSignIn: async () => {
      const pending = snapshot.state === "unavailable" ? snapshot.account : snapshot;
      if (disposed || cancelling !== undefined || pending?.state !== "signing-in") return;
      const attemptId = pending.attemptId;
      const request = ++epoch;
      cancelling = request;
      completionController?.abort();
      refreshing = undefined;
      scheduleSignInExpiry(pending.expiresAt, request);
      busy = true; notify();
      try {
        const result = await readWithDeadline(signal => client.cancelChatGptSignIn(attemptId, signal), "CHATGPT_AUTH_UNAVAILABLE");
        if (!current(request)) return;
        if (result.state === "cancelled") {
          closePopup();
          const account = await queryAccount();
          if (!current(request)) return;
          if (account.state === "signing-in") problem("uncertain", "CHATGPT_AUTH_UNAVAILABLE", account);
          // A session stored before Cancel settled is only ready once the guarded check confirms it.
          else if (account.state === "signed-out") accept(account);
          else await checkCompleted(request);
        } else if (result.state === "uncertain") await reconcileProblem(request, result.code);
        else await reconcileProblem(request, result.code, "refused");
      } catch { await reconcileProblem(request); }
      finally { if (cancelling === request) cancelling = undefined; if (current(request)) { busy = false; notify(); } }
    },
  };
}
