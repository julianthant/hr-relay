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
  foreground?: boolean;
  expiryCheck?: "waiting" | "owed" | "checked" | undefined;
  expiryBinding?: ChatGptAccountSnapshot | undefined;
  authCheckRequired?: boolean | undefined;
  disposed?: boolean;
  busy?: boolean;
  loaded?: boolean;
  cancelling?: number | undefined;
  checking?: number | undefined;
  popup?: ChatGptAuthorizationWindow | undefined;
  refreshing?: Promise<void> | undefined;
  controller?: AbortController | undefined;
};
export const UNAVAILABLE = "CHATGPT_AUTH_UNAVAILABLE";
export const retainsCheckedDeadline = (code: ErrorCatalogCode): boolean => code === UNAVAILABLE || code === "CHATGPT_USAGE_UNAVAILABLE";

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
    refreshExpiredAccount(m);
  }
}

export async function queryAccount(m: ServedAccount): Promise<ChatGptAccountView> {
  return (await m.queryStatus()).account;
}

type ProblemState = "failed" | "refused" | "uncertain" | "check-failed";

function heldAccount(m: ServedAccount): ChatGptAccountView | undefined {
  return m.cancelling === undefined && "account" in m.resource ? m.resource.account : undefined;
}

function rejectedAccount(m: ServedAccount, code: ErrorCatalogCode, account: ChatGptAccountView | undefined): ChatGptAccountView | undefined {
  const prior = heldAccount(m);
  if (account?.state === "connected" && prior?.state === "expired") return prior;
  if (account?.state === "unavailable" && retainsCheckedDeadline(code) && (prior?.state === "expired" || prior?.state === "connected")) return prior;
  return account;
}

function updateProblemExpiry(m: ServedAccount, { kind, code }: { kind: ProblemState; code: ErrorCatalogCode },
  current: ChatGptAccountView | undefined, binding: ChatGptAccountSnapshot | undefined): void {
  if (current?.state !== "expired") {
    m.expiryBinding = m.authCheckRequired && retainsCheckedDeadline(code) && current?.state === "connected" && binding?.state === "connected" ? binding : undefined;
  }
  if (m.expiryCheck === "checked" || kind === "check-failed" && m.expiryCheck === "owed") return;
  m.expiryCheck = kind === "check-failed" && current?.state === "connected" ? "waiting" : undefined;
}
export function problem(m: ServedAccount, kind: ProblemState, code: ErrorCatalogCode = UNAVAILABLE, account = heldAccount(m)): void {
  const binding = kind === "check-failed" ? m.expiryBinding ?? m.snapshot : undefined;
  const state = kind === "check-failed" ? "failed" : kind;
  const current = kind === "check-failed" ? rejectedAccount(m, code, account) : account;
  const held = current === undefined ? {} : { account: current };
  m.authCheckRequired ||= kind === "check-failed" && code === UNAVAILABLE;
  updateProblemExpiry(m, { kind, code }, current, binding);
  m.expiry();
  m.resource = { state, code, ...held };
  m.snapshot = { state: "unavailable", code, message: ERROR_CATALOG[code].text, ...held };
  if (current?.state === "signing-in") scheduleSignInExpiry(m, current.expiresAt, m.epoch);
  if (current?.state === "connected" && !markConnectedExpired(m, binding)) scheduleConnectedExpiry(m, current.expiresAt);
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
  m.expiryBinding = m.expiryCheck = m.authCheckRequired = undefined;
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
  m.expiryBinding = m.expiryCheck = m.authCheckRequired = undefined;
  m.resource = { state: "loading", attemptId };
  m.snapshot = { state: "signing-in", attemptId, expiresAt, authorizationUrl };
  scheduleSignInExpiry(m, expiresAt, request);
  notifyAccount(m);
}

const EXPIRED = { state: "expired" } as const;

function holdConnectedExpiry(m: ServedAccount): void {
  m.expiryBinding ??= m.snapshot;
  m.snapshot = EXPIRED;
  m.resource = { state: "loaded", account: EXPIRED };
  if (m.expiryCheck !== "checked") m.expiryCheck = "owed";
}

export function accept(m: ServedAccount, account: ChatGptAccountState): void {
  m.expiry();
  if (account.state === "unavailable") {
    const prior = "account" in m.resource ? m.resource.account : undefined;
    const held = account.code === "CHATGPT_USAGE_UNAVAILABLE" && (prior?.state === "connected" || prior?.state === "expired") ? prior : account;
    problem(m, "failed", account.code, held);
    return;
  }
  if (account.state === "connected" && msUntil(m, account.expiresAt) === 0) {
    if (m.expiryCheck === "checked") problem(m, "failed", UNAVAILABLE, EXPIRED);
    else {
      holdConnectedExpiry(m);
      notifyAccount(m);
    }
    return;
  }
  m.expiryBinding = m.expiryCheck = m.authCheckRequired = undefined;
  m.resource = { state: account.state === "signed-out" ? "empty" : "loaded", account };
  m.snapshot = account;
  if (account.state === "connected") scheduleConnectedExpiry(m, account.expiresAt);
  notifyAccount(m);
}

function scheduleConnectedExpiry(m: ServedAccount, expiresAt: string): void {
  m.expiry(() => {
    if (msUntil(m, expiresAt) !== 0) scheduleConnectedExpiry(m, expiresAt);
    else refreshExpiredAccount(m);
  }, msUntil(m, expiresAt));
}

function markConnectedExpired(m: ServedAccount, priorBinding?: ChatGptAccountSnapshot): boolean {
  const { snapshot, resource } = m;
  const account = snapshot.state === "unavailable" ? snapshot.account : snapshot;
  if (account?.state !== "connected" || account.expiresAt === undefined || msUntil(m, account.expiresAt) !== 0) return false;
  m.expiry();
  const refreshable = snapshot.state === "connected" || m.expiryCheck === "waiting" || m.expiryCheck === "owed";
  if (refreshable) {
    m.expiryBinding ??= priorBinding;
    holdConnectedExpiry(m);
  } else if (snapshot.state === "unavailable" && "code" in resource) {
    m.snapshot = { ...snapshot, account: EXPIRED };
    m.resource = { ...resource, account: EXPIRED };
  }
  return true;
}

export function refreshExpiredAccount(m: ServedAccount): void {
  if (m.disposed) return;
  if (markConnectedExpired(m)) notifyAccount(m);
  if (m.expiryCheck !== "owed" || m.busy || m.refreshing !== undefined || !m.foreground || globalThis.document?.visibilityState === "hidden") return;
  void m.refresh();
}

export async function reconcileProblem(m: ServedAccount, request: number, code?: ErrorCatalogCode, state: "uncertain" | "refused" = "uncertain"): Promise<void> {
  if (!isCurrent(m, request)) return;
  try {
    const account = await queryAccount(m);
    if (isCurrent(m, request)) problem(m, state, code, account);
  } catch { if (isCurrent(m, request)) problem(m, state, code); }
}
