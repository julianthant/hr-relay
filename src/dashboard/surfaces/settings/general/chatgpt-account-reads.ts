import { CHATGPT_COMPLETION_READ_DEADLINE_MS, readWithDeadline } from "../../../client/read-deadline.js";
import type { ChatGptSignInCompletion } from "../../../../models/dashboard/chatgpt-account.js";
import { acceptChecked, checkCompleted, checkedStatus, expireSignIn, isCurrent, MAX_TIMER_MS, notifyAccount, problem, reconcileProblem, scheduleSignInExpiry, signingIn, type ServedAccount } from "./chatgpt-account-served.js";

type CompletionStep = "completed" | "settled" | "retry";

async function untilAborted(signal: AbortSignal): Promise<void> {
  if (!signal.aborted) await new Promise<void>(resolve => { signal.addEventListener("abort", () => resolve(), { once: true }); });
}

async function settleCompletion(m: ServedAccount, request: number, result: Exclude<ChatGptSignInCompletion, { state: "completed" }>): Promise<void> {
  if (result.state === "uncertain") await reconcileProblem(m, request, result.code);
  else if (result.code === "CHATGPT_AUTH_EXPIRED") expireSignIn(m);
  else problem(m, "refused", result.code);
}

async function completionStep(m: ServedAccount, attempt: { attemptId: string; expiresAt: string }, request: number, controller: AbortController): Promise<CompletionStep> {
  const { attemptId, expiresAt } = attempt;
  try {
    const result: ChatGptSignInCompletion = await readWithDeadline(signal => m.client.completeChatGptSignIn(attemptId, signal), "CHATGPT_AUTH_UNAVAILABLE", Math.min(MAX_TIMER_MS, Math.max(CHATGPT_COMPLETION_READ_DEADLINE_MS, Date.parse(expiresAt) - m.nowMs())), controller.signal);
    if (!isCurrent(m, request)) return "settled";
    if (result.state === "completed") return "completed";
    await settleCompletion(m, request, result);
    return "settled";
  } catch {
    if (controller.signal.aborted) return "retry";
    await reconcileProblem(m, request);
    if (!isCurrent(m, request)) return "settled";
    scheduleSignInExpiry(m, expiresAt, request);
    await untilAborted(controller.signal);
    return "retry";
  }
}

async function pollCompletion(m: ServedAccount, attempt: { attemptId: string; expiresAt: string }, request: number, watch: { controller?: AbortController }): Promise<boolean> {
  while (isCurrent(m, request)) {
    if (Date.parse(attempt.expiresAt) <= m.nowMs()) { expireSignIn(m); return false; }
    const controller = new AbortController();
    watch.controller = controller;
    m.completionController = controller;
    const step = await completionStep(m, attempt, request, controller);
    if (step !== "retry") return step === "completed";
  }
  return false;
}

export async function completeSignIn(m: ServedAccount, attempt: { attemptId: string; expiresAt: string }, request: number): Promise<void> {
  m.completionController?.abort();
  const watch: { controller?: AbortController } = {};
  const recheck = () => { watch.controller?.abort(); };
  const visible = () => { if (document.visibilityState === "visible") recheck(); };
  window.addEventListener("focus", recheck);
  document.addEventListener("visibilitychange", visible);
  let completed = false;
  try {
    completed = await pollCompletion(m, attempt, request, watch);
  } finally {
    window.removeEventListener("focus", recheck);
    document.removeEventListener("visibilitychange", visible);
    if (m.completionController === watch.controller) m.completionController = undefined;
  }
  if (completed && isCurrent(m, request)) await checkCompleted(m, request);
}

async function readAccount(m: ServedAccount): Promise<void> {
  const request = ++m.epoch;
  m.completionController?.abort();
  const controller = new AbortController();
  m.completionController = controller;
  m.busy = true; m.checking = request; notifyAccount(m);
  try {
    const { account, connection } = await checkedStatus(m, request, controller.signal);
    if (!isCurrent(m, request)) return;
    m.loaded = true;
    if (account.state !== "signing-in") { acceptChecked(m, account, connection); return; }
    m.checking = undefined;
    const authorizationUrl = account.authorizationUrl;
    signingIn(m, { attemptId: account.attemptId, expiresAt: account.expiresAt, ...(authorizationUrl === undefined ? {} : { authorizationUrl }) }, request);
    await completeSignIn(m, account, request);
  } catch { if (isCurrent(m, request)) problem(m, "failed", "CHATGPT_AUTH_UNAVAILABLE"); }
  finally { if (isCurrent(m, request)) { m.busy = false; m.checking = undefined; notifyAccount(m); } }
}

export function refreshAccount(m: ServedAccount): Promise<void> {
  if (m.refreshing !== undefined) return m.refreshing;
  const reading = readAccount(m).finally(() => { if (m.refreshing === reading) { m.refreshing = undefined; notifyAccount(m); } });
  m.refreshing = reading;
  return reading;
}
