import type { ChatGptAccountQueries } from "../../../client/queries/chatgpt-account-queries.js";
import type { ChatGptAccountState, ChatGptAccountStatus, ChatGptAccountView } from "../../../../models/dashboard/chatgpt-account.js";
import { ERROR_CATALOG, type ErrorCatalogCode } from "../../../../models/failures/error-catalog.js";
import type { ChatGptAccountResource, ChatGptAccountSnapshot, ChatGptAuthorizationWindow } from "./chatgpt-account-model.js";

export type ServedAccount = {
  readonly client: ChatGptAccountQueries;
  readonly open: () => ChatGptAuthorizationWindow | undefined;
  readonly nowMs: () => number;
  readonly expiry: (run?: () => void, delayMs?: number) => void;
  readonly queryStatus: (signal?: AbortSignal) => Promise<ChatGptAccountStatus>;
  readonly refresh: () => Promise<void>;
  readonly listeners: Set<() => void>;
  snapshot: ChatGptAccountSnapshot;
  resource: ChatGptAccountResource;
  epoch: number;
  disposed?: boolean;
  busy?: boolean;
  loaded?: boolean;
  disconnecting?: { request: number; expiryDue: boolean } | undefined;
  cancelling?: number | undefined;
  checking?: number | undefined;
  popup?: ChatGptAuthorizationWindow | undefined;
  refreshing?: Promise<void> | undefined;
  controller?: AbortController | undefined;
};

export const UNAVAILABLE = "CHATGPT_AUTH_UNAVAILABLE";

export function msUntil(m: ServedAccount, instant: string, floorMs = 0): number {
  return Math.min(2_147_483_647, Math.max(floorMs, Date.parse(instant) - m.nowMs()));
}

export function notifyAccount(m: ServedAccount): void {
  for (const listener of m.listeners) listener();
}

export function isCurrent(m: ServedAccount, request: number): boolean {
  return !m.disposed && request === m.epoch;
}

export function begin(m: ServedAccount): number {
  m.busy = true;
  const request = ++m.epoch;
  notifyAccount(m);
  return request;
}

export function finish(m: ServedAccount, request: number): void {
  if (isCurrent(m, request)) {
    m.busy = false;
    notifyAccount(m);
  }
}

export async function queryAccount(m: ServedAccount): Promise<ChatGptAccountView> {
  return (await m.queryStatus()).account;
}

export function problem(m: ServedAccount, state: "failed" | "refused" | "uncertain", code: ErrorCatalogCode = UNAVAILABLE, account: ChatGptAccountView | undefined =
  m.cancelling === undefined && "account" in m.resource ? m.resource.account : undefined): void {
  const held = account === undefined ? {} : { account };
  m.expiry();
  m.resource = { state, code, ...held };
  m.snapshot = { state: "unavailable", code, message: ERROR_CATALOG[code].text, ...held };
  if (account?.state === "signing-in") scheduleSignInExpiry(m, account.expiresAt, m.epoch);
  notifyAccount(m);
}

export function closePopup(m: ServedAccount): void {
  const popup = m.popup;
  m.popup = undefined;
  try { popup?.close(); }
  catch { if (!m.disposed) problem(m, "failed"); }
}

export function expireSignIn(m: ServedAccount): void {
  ++m.epoch;
  m.controller?.abort();
  m.busy = false;
  m.cancelling = m.refreshing = undefined;
  m.expiry();
  m.resource = { state: "refused", code: "CHATGPT_AUTH_EXPIRED" };
  m.snapshot = { state: "sign-in-expired" };
  closePopup(m);
  notifyAccount(m);
}

export function scheduleSignInExpiry(m: ServedAccount, expiresAt: string, request: number): void {
  m.expiry(() => { if (isCurrent(m, request)) expireSignIn(m); }, msUntil(m, expiresAt));
}

export function signingIn(m: ServedAccount, { attemptId, expiresAt, authorizationUrl }: { attemptId: string; expiresAt: string; authorizationUrl: string }, request: number): void {
  m.resource = { state: "loading", attemptId };
  m.snapshot = { state: "signing-in", attemptId, expiresAt, authorizationUrl };
  scheduleSignInExpiry(m, expiresAt, request);
  notifyAccount(m);
}

export function accept(m: ServedAccount, account: ChatGptAccountState): void {
  m.expiry();
  if (account.state === "unavailable") {
    problem(m, "failed", account.code, account);
    return;
  }
  m.resource = { state: account.state === "signed-out" ? "empty" : "loaded", account };
  m.snapshot = account;
  if (account.state === "connected") {
    const remaining = msUntil(m, account.expiresAt);
    if (remaining === 0) m.snapshot = { state: "expired" };
    else m.expiry(() => {
      if (m.disconnecting?.request === m.epoch) m.disconnecting.expiryDue = true;
      else void m.refresh();
    }, remaining);
  }
  notifyAccount(m);
}

export async function reconcileProblem(m: ServedAccount, request: number, code?: ErrorCatalogCode, state: "uncertain" | "refused" = "uncertain"): Promise<void> {
  if (!isCurrent(m, request)) return;
  try {
    const account = await queryAccount(m);
    if (isCurrent(m, request)) problem(m, state, code, account);
  } catch { if (isCurrent(m, request)) problem(m, state, code); }
}
