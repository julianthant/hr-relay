import { CHATGPT_ACCOUNT_READ_DEADLINE_MS, readWithDeadline } from "../../../client/read-deadline.js";
import type { ChatGptAccountQueries } from "../../../client/queries/chatgpt-account-queries.js";
import type { ChatGptAccountState, ChatGptAccountStatus, ChatGptAccountView } from "../../../../models/dashboard/chatgpt-account.js";
import { ERROR_CATALOG, type ErrorCatalogCode } from "../../../../models/failures/error-catalog.js";
import type { ChatGptAccountResource, ChatGptAccountSnapshot, ChatGptAuthorizationWindow } from "./chatgpt-account-model.js";

export type ExpiryTimer = Readonly<{ set: (run: () => void, delayMs: number) => void; clear: () => void }>;
export type ServedAccount = {
  readonly client: ChatGptAccountQueries;
  readonly open: () => ChatGptAuthorizationWindow | undefined;
  readonly nowMs: () => number;
  readonly expiry: ExpiryTimer;
  readonly queryStatus: (signal?: AbortSignal) => Promise<ChatGptAccountStatus>;
  readonly refresh: () => Promise<void>;
  readonly listeners: Set<() => void>;
  snapshot: ChatGptAccountSnapshot;
  resource: ChatGptAccountResource;
  epoch: number;
  disposed: boolean;
  busy: boolean;
  loaded: boolean;
  cancelling: number | undefined;
  checking: number | undefined;
  ownedPopup: ChatGptAuthorizationWindow | undefined;
  refreshing: Promise<void> | undefined;
  completionController: AbortController | undefined;
};
type ProblemState = "failed" | "refused" | "uncertain";

export const MAX_TIMER_MS = 2_147_483_647;

export function createServedAccount(input: Pick<ServedAccount, "client" | "open" | "nowMs" | "expiry" | "queryStatus" | "refresh">): ServedAccount {
  return { ...input, listeners: new Set(), snapshot: { state: "loading" }, resource: { state: "loading" }, epoch: 0, disposed: false, busy: false, loaded: false,
    cancelling: undefined, checking: undefined, ownedPopup: undefined, refreshing: undefined, completionController: undefined };
}

export function notifyAccount(m: ServedAccount): void {
  for (const listener of m.listeners) listener();
}

export function isCurrent(m: ServedAccount, request: number): boolean {
  return !m.disposed && request === m.epoch;
}

export async function queryAccount(m: ServedAccount): Promise<ChatGptAccountState> {
  return (await m.queryStatus()).account;
}

export function shownState(m: ServedAccount) {
  return m.snapshot.state === "unavailable" ? m.snapshot.account?.state : m.snapshot.state;
}

export function problem(m: ServedAccount, state: ProblemState, code: ErrorCatalogCode, account: ChatGptAccountView | undefined = "account" in m.resource ? m.resource.account : undefined): void {
  m.expiry.clear();
  m.resource = { state, code, ...(account === undefined ? {} : { account }) };
  m.snapshot = { state: "unavailable", code, message: ERROR_CATALOG[code].text, ...(account === undefined ? {} : { account }) };
  if (account?.state === "signing-in") scheduleSignInExpiry(m, account.expiresAt, m.epoch);
  notifyAccount(m);
}

export function closePopup(m: ServedAccount): void {
  const popup = m.ownedPopup;
  m.ownedPopup = undefined;
  try { popup?.close(); }
  catch { if (!m.disposed) problem(m, "failed", "CHATGPT_AUTH_UNAVAILABLE"); }
}

export function expireSignIn(m: ServedAccount): void {
  ++m.epoch;
  m.completionController?.abort();
  m.busy = false;
  m.cancelling = undefined;
  m.refreshing = undefined;
  m.expiry.clear();
  m.resource = { state: "refused", code: "CHATGPT_AUTH_EXPIRED" };
  m.snapshot = { state: "sign-in-expired" };
  closePopup(m);
  notifyAccount(m);
}

export function scheduleSignInExpiry(m: ServedAccount, expiresAt: string, request: number): void {
  m.expiry.set(() => { if (isCurrent(m, request)) expireSignIn(m); }, Math.min(MAX_TIMER_MS, Math.max(0, Date.parse(expiresAt) - m.nowMs())));
}

export function signingIn(m: ServedAccount, attempt: { attemptId: string; expiresAt: string; authorizationUrl?: string }, request: number): void {
  m.resource = { state: "loading", attemptId: attempt.attemptId };
  m.snapshot = { state: "signing-in", ...attempt };
  scheduleSignInExpiry(m, attempt.expiresAt, request);
  notifyAccount(m);
}

export function accept(m: ServedAccount, account: ChatGptAccountState): void {
  m.expiry.clear();
  if (account.state === "unavailable") { problem(m, "failed", account.code, account); return; }
  m.resource = { state: account.state === "signed-out" ? "empty" : "loaded", account };
  m.snapshot = account.state === "connected" && Date.parse(account.expiresAt) <= m.nowMs() ? { state: "expired" } : account;
  if (account.state === "connected" && m.snapshot.state === "connected") {
    m.expiry.set(() => { void m.refresh(); }, Math.min(MAX_TIMER_MS, Date.parse(account.expiresAt) - m.nowMs()));
  }
  notifyAccount(m);
}

export function acceptChecked(m: ServedAccount, account: ChatGptAccountState, { failureCode }: ChatGptAccountStatus["connection"]): void {
  if (failureCode !== null && (account.state === "expired" || account.state === "connected" && account.planUsage === "enabled")) problem(m, "failed", failureCode, account);
  else accept(m, account);
}

export async function reconcileProblem(m: ServedAccount, request: number, code: ErrorCatalogCode = "CHATGPT_AUTH_UNAVAILABLE", state: "uncertain" | "refused" = "uncertain"): Promise<void> {
  if (!isCurrent(m, request)) return;
  try {
    const account = await queryAccount(m);
    if (isCurrent(m, request)) problem(m, state, code, account);
  } catch { if (isCurrent(m, request)) problem(m, state, code); }
}

export async function checkedStatus(m: ServedAccount, request: number, signal: AbortSignal): Promise<ChatGptAccountStatus> {
  const read = await m.queryStatus(signal);
  if (!isCurrent(m, request) || read.account.state === "signed-out" || read.account.state === "signing-in") return read;
  return readWithDeadline(check => m.client.checkChatGptAccount(check), "CHATGPT_AUTH_UNAVAILABLE", CHATGPT_ACCOUNT_READ_DEADLINE_MS, signal);
}

export async function checkCompleted(m: ServedAccount, request: number): Promise<void> {
  m.expiry.clear();
  const controller = new AbortController();
  m.completionController = controller;
  m.checking = request; m.resource = { state: "loading" }; m.snapshot = { state: "loading" }; notifyAccount(m);
  try {
    const { account, connection } = await checkedStatus(m, request, controller.signal);
    if (!isCurrent(m, request)) return;
    if (account.state === "signing-in") problem(m, "refused", "CHATGPT_AUTH_CANCELLED", account);
    else acceptChecked(m, account, connection);
  } catch { if (isCurrent(m, request)) problem(m, "failed", "CHATGPT_AUTH_UNAVAILABLE"); }
  finally {
    if (m.checking === request) m.checking = undefined;
    if (m.completionController === controller) m.completionController = undefined;
    if (isCurrent(m, request)) notifyAccount(m);
  }
}
