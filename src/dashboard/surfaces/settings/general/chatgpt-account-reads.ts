import { CHATGPT_ACCOUNT_READ_DEADLINE_MS, CHATGPT_COMPLETION_READ_DEADLINE_MS, readWithDeadline } from "../../../client/read-deadline.js";
import type { ChatGptAccountState, ChatGptAccountStatus } from "../../../../models/dashboard/chatgpt-account.js";
import {
  accept, expireSignIn, finish, isCurrent, msUntil, notifyAccount, problem, reconcileProblem, refreshExpiredAccount, retainsCheckedDeadline,
  scheduleSignInExpiry, signingIn, UNAVAILABLE, type ServedAccount,
} from "./chatgpt-account-served.js";

type Attempt = Readonly<{ attemptId: string; expiresAt: string }>;

type Connected = Extract<ChatGptAccountState, { state: "connected" }>;
type Settled = (status: ChatGptAccountStatus, observed?: Connected) => Promise<void> | void;

function acceptChecked(m: ServedAccount, account: ChatGptAccountState, { connection: { failureCode } }: ChatGptAccountStatus, observed?: Connected): void {
  if (account.state === "unavailable") {
    const held = retainsCheckedDeadline(account.code) ? observed ?? account : account;
    problem(m, "check-failed", account.code, held);
  } else if (account.state === "expired" && m.expiryBinding !== undefined) {
    problem(m, "check-failed", failureCode ?? "CHATGPT_ACCOUNT_EXPIRED", account);
  } else if (failureCode !== null && (account.state === "expired" || account.state === "connected" && account.planUsage === "enabled")) {
    problem(m, "check-failed", failureCode, account);
  } else accept(m, account);
}

async function checkAccount(m: ServedAccount, request: number, settle: Settled): Promise<void> {
  const controller = m.controller = new AbortController();
  let observed: Connected | undefined;
  m.checking = request;
  notifyAccount(m);
  try {
    const read = await m.queryStatus(controller.signal);
    if (!isCurrent(m, request)) return;
    if (read.account.state === "connected") observed = read.account;
    const status = read.account.state === "signed-out" || read.account.state === "signing-in" ? read
      : await readWithDeadline(check => m.client.checkChatGptAccount(check), UNAVAILABLE, CHATGPT_ACCOUNT_READ_DEADLINE_MS, controller.signal);
    if (isCurrent(m, request)) await settle(status, observed);
  } catch {
    if (isCurrent(m, request)) problem(m, m.resource.state === "uncertain" ? "uncertain" : "check-failed", UNAVAILABLE, observed);
  } finally {
    if (m.checking === request) m.checking = undefined;
    if (m.controller === controller) m.controller = undefined;
    if (isCurrent(m, request)) notifyAccount(m);
  }
}

export function checkCompleted(m: ServedAccount, request: number): Promise<void> {
  m.expiry();
  m.resource = m.snapshot = { state: "loading" };
  return checkAccount(m, request, (status, observed) => {
    const { account } = status;
    if (account.state === "signing-in") problem(m, "refused", "CHATGPT_AUTH_CANCELLED", account);
    else acceptChecked(m, account, status, observed);
  });
}

async function completionStep(m: ServedAccount, { attemptId, expiresAt }: Attempt, request: number, signal: AbortSignal): Promise<boolean | undefined> {
  try {
    const result = await readWithDeadline(check => m.client.completeChatGptSignIn(attemptId, check), UNAVAILABLE, msUntil(m, expiresAt, CHATGPT_COMPLETION_READ_DEADLINE_MS), signal);
    if (!isCurrent(m, request)) return false;
    if (result.state === "completed") return true;
    if (result.state === "uncertain") await reconcileProblem(m, request, result.code);
    else if (result.code === "CHATGPT_AUTH_EXPIRED") expireSignIn(m);
    else problem(m, "refused", result.code);
    return false;
  } catch {
    if (!signal.aborted) {
      await reconcileProblem(m, request);
      if (isCurrent(m, request)) {
        scheduleSignInExpiry(m, expiresAt, request);
        await new Promise<void>(resolve => { if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true }); });
      }
    }
  }
  return undefined;
}

export async function completeSignIn(m: ServedAccount, attempt: Attempt, request: number): Promise<void> {
  m.controller?.abort();
  let controller: AbortController | undefined;
  let completed: boolean | undefined;
  const recheck = () => { controller?.abort(); };
  const visible = () => { if (document.visibilityState === "visible") recheck(); };
  window.addEventListener("focus", recheck);
  document.addEventListener("visibilitychange", visible);
  try {
    while (completed === undefined && isCurrent(m, request)) {
      if (msUntil(m, attempt.expiresAt) === 0) {
        expireSignIn(m);
        return;
      }
      controller = m.controller = new AbortController();
      completed = await completionStep(m, attempt, request, controller.signal);
    }
  } finally {
    window.removeEventListener("focus", recheck);
    document.removeEventListener("visibilitychange", visible);
    if (m.controller === controller) m.controller = undefined;
  }
  if (completed && isCurrent(m, request)) await checkCompleted(m, request);
}

async function readAccount(m: ServedAccount): Promise<void> {
  const request = ++m.epoch;
  m.controller?.abort();
  m.busy = true;
  await checkAccount(m, request, async (status, observed) => {
    const { account } = status;
    m.loaded = true;
    if (account.state !== "signing-in") {
      acceptChecked(m, account, status, observed);
      return;
    }
    m.checking = undefined;
    signingIn(m, account, request);
    await completeSignIn(m, account, request);
  });
  finish(m, request);
}

export function refreshAccount(m: ServedAccount): Promise<void> {
  if (m.refreshing !== undefined) return m.refreshing;
  if (m.expiryCheck === "owed") m.expiryCheck = "checked";
  const reading = readAccount(m).finally(() => { if (m.refreshing === reading) {
    m.refreshing = undefined;
    notifyAccount(m);
    refreshExpiredAccount(m);
  } });
  return m.refreshing = reading;
}
