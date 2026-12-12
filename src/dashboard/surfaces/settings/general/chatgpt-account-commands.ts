import { readWithDeadline } from "../../../client/read-deadline.js";
import { ChatGptAuthorizationUrlSchema } from "../../../../models/dashboard/chatgpt-account.js";
import type { ErrorCatalogCode } from "../../../../models/failures/error-catalog.js";
import type { ChatGptAuthorizationWindow } from "./chatgpt-account-model.js";
import { completeSignIn } from "./chatgpt-account-reads.js";
import { accept, checkCompleted, closePopup, isCurrent, notifyAccount, problem, reconcileProblem, scheduleSignInExpiry, shownState, signingIn, type ServedAccount } from "./chatgpt-account-served.js";

type SignInInput = { readonly usePlan: boolean };

function requestSignOut(m: ServedAccount) {
  return readWithDeadline(signal => m.client.signOutChatGpt(signal), "CHATGPT_AUTH_UNAVAILABLE");
}

async function reread(m: ServedAccount, request: number): Promise<void> {
  try {
    const account = (await m.queryStatus()).account;
    if (isCurrent(m, request) && account.state !== "signing-in") accept(m, account);
  } catch { return; }
}

async function forgetExpired(m: ServedAccount, request: number): Promise<boolean> {
  const ended = await requestSignOut(m);
  if (!isCurrent(m, request)) return false;
  if (ended.state !== "signed-out") { await reconcileProblem(m, request, ended.code, ended.state); return false; }
  accept(m, { state: "signed-out" });
  return true;
}

async function abandonAttempt(m: ServedAccount, attemptId: string, request: number): Promise<void> {
  const cancelled = await m.client.cancelChatGptSignIn(attemptId);
  if (!isCurrent(m, request)) return;
  if (cancelled.state === "cancelled") problem(m, "refused", "CHATGPT_AUTH_CANCELLED");
  else await reconcileProblem(m, request);
}

async function startSignIn(m: ServedAccount, input: SignInInput, request: number, { popup, reconnecting }: { popup: ChatGptAuthorizationWindow; reconnecting: boolean }): Promise<void> {
  if (reconnecting && !await forgetExpired(m, request)) return;
  const result = await m.client.startChatGptSignIn(input);
  if (!isCurrent(m, request)) return;
  if (result.state === "refused") { problem(m, "refused", result.code); return; }
  if (result.state === "uncertain") { await reconcileProblem(m, request, result.code); return; }
  try { popup.navigate(ChatGptAuthorizationUrlSchema.parse(result.authorizationUrl)); }
  catch { await abandonAttempt(m, result.attemptId, request); return; }
  signingIn(m, { attemptId: result.attemptId, expiresAt: result.expiresAt, authorizationUrl: result.authorizationUrl }, request);
  await completeSignIn(m, result, request);
}

export async function signInAccount(m: ServedAccount, input: SignInInput): Promise<void> {
  if (m.disposed || m.busy || m.resource.state === "loading") return;
  let popup: ChatGptAuthorizationWindow | undefined;
  try { popup = m.open(); }
  catch { problem(m, "refused", "CHATGPT_AUTH_UNAVAILABLE"); return; }
  if (popup === undefined) { problem(m, "refused", "CHATGPT_AUTH_UNAVAILABLE"); return; }
  m.ownedPopup = popup;
  const reconnecting = shownState(m) === "expired";
  m.expiry.clear();
  m.busy = true; notifyAccount(m);
  const request = ++m.epoch;
  try { await startSignIn(m, input, request, { popup, reconnecting }); }
  catch { await reconcileProblem(m, request); }
  finally {
    if (m.ownedPopup === popup) closePopup(m);
    if (isCurrent(m, request)) { m.busy = false; notifyAccount(m); }
  }
}

export async function signOutAccount(m: ServedAccount): Promise<ErrorCatalogCode | undefined> {
  if (m.disposed || m.busy || shownState(m) !== "connected" && shownState(m) !== "expired") return undefined;
  const request = ++m.epoch;
  m.busy = true; notifyAccount(m);
  try {
    const result = await requestSignOut(m);
    if (!isCurrent(m, request)) return undefined;
    if (result.state === "signed-out") { accept(m, { state: "signed-out" }); return undefined; }
    if (result.state === "uncertain") await reread(m, request);
    return result.code;
  } catch {
    await reread(m, request);
    return "CHATGPT_AUTH_UNAVAILABLE";
  } finally { if (isCurrent(m, request)) { m.busy = false; notifyAccount(m); } }
}

async function afterCancelled(m: ServedAccount, request: number): Promise<void> {
  closePopup(m);
  const account = (await m.queryStatus()).account;
  if (!isCurrent(m, request)) return;
  if (account.state === "signing-in") problem(m, "uncertain", "CHATGPT_AUTH_UNAVAILABLE", account);
  else if (account.state === "signed-out") accept(m, account);
  else await checkCompleted(m, request);
}

export async function cancelAccountSignIn(m: ServedAccount): Promise<void> {
  const pending = m.snapshot.state === "unavailable" ? m.snapshot.account : m.snapshot;
  if (m.disposed || m.cancelling !== undefined || pending?.state !== "signing-in") return;
  const attemptId = pending.attemptId;
  const request = ++m.epoch;
  m.cancelling = request;
  m.completionController?.abort();
  m.refreshing = undefined;
  scheduleSignInExpiry(m, pending.expiresAt, request);
  m.busy = true; notifyAccount(m);
  try {
    const result = await readWithDeadline(signal => m.client.cancelChatGptSignIn(attemptId, signal), "CHATGPT_AUTH_UNAVAILABLE");
    if (!isCurrent(m, request)) return;
    if (result.state === "cancelled") await afterCancelled(m, request);
    else if (result.state === "uncertain") await reconcileProblem(m, request, result.code);
    else await reconcileProblem(m, request, result.code, "refused");
  } catch { await reconcileProblem(m, request); }
  finally {
    if (m.cancelling === request) m.cancelling = undefined;
    if (isCurrent(m, request)) { m.busy = false; notifyAccount(m); }
  }
}
