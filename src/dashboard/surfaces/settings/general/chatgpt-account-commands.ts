import { readWithDeadline } from "../../../client/read-deadline.js";
import { ChatGptAuthorizationUrlSchema } from "../../../../models/dashboard/chatgpt-account.js";
import type { ErrorCatalogCode } from "../../../../models/failures/error-catalog.js";
import type { ChatGptAuthorizationWindow } from "./chatgpt-account-model.js";
import { checkCompleted, completeSignIn } from "./chatgpt-account-reads.js";
import { accept, begin, closePopup, finish, isCurrent, msUntil, problem, queryAccount, reconcileProblem, scheduleSignInExpiry, signingIn, UNAVAILABLE, type ServedAccount } from "./chatgpt-account-served.js";

type SignInInput = { readonly usePlan: boolean };

function pendingAccount(m: ServedAccount) {
  return m.snapshot.state === "unavailable" ? m.snapshot.account : m.snapshot;
}

function requestSignOut(m: ServedAccount) {
  return readWithDeadline(signal => m.client.signOutChatGpt(signal), UNAVAILABLE);
}

async function reread(m: ServedAccount, request: number): Promise<void> {
  try {
    const account = await queryAccount(m);
    if (isCurrent(m, request) && account.state !== "signing-in") accept(m, account);
  } catch { return; }
}

async function startSignIn(m: ServedAccount, input: SignInInput, request: number, popup: ChatGptAuthorizationWindow): Promise<void> {
  if (pendingAccount(m)?.state === "expired") {
    const ended = await requestSignOut(m);
    if (!isCurrent(m, request)) return;
    if (ended.state !== "signed-out") {
      await reconcileProblem(m, request, ended.code, ended.state);
      return;
    }
    accept(m, { state: "signed-out" });
  }
  const result = await m.client.startChatGptSignIn(input);
  if (!isCurrent(m, request)) return;
  if (result.state === "refused") {
    problem(m, "refused", result.code);
    return;
  }
  if (result.state === "uncertain") {
    await reconcileProblem(m, request, result.code);
    return;
  }
  try { popup.navigate(ChatGptAuthorizationUrlSchema.parse(result.authorizationUrl)); }
  catch {
    const cancelled = await m.client.cancelChatGptSignIn(result.attemptId);
    if (cancelled.state !== "cancelled") await reconcileProblem(m, request);
    else if (isCurrent(m, request)) problem(m, "refused", "CHATGPT_AUTH_CANCELLED");
    return;
  }
  signingIn(m, result, request);
  await completeSignIn(m, result, request);
}

export async function signInAccount(m: ServedAccount, input: SignInInput): Promise<void> {
  if (m.disposed || m.busy || m.resource.state === "loading" || m.resource.state === "uncertain") return;
  let popup: ChatGptAuthorizationWindow | undefined;
  try { popup = m.open(); }
  catch {
    problem(m, "refused");
    return;
  }
  if (popup === undefined) {
    problem(m, "refused");
    return;
  }
  m.popup = popup;
  m.expiry();
  const request = begin(m);
  try { await startSignIn(m, input, request, popup); }
  catch { await reconcileProblem(m, request); }
  finally {
    if (m.popup === popup) closePopup(m);
    finish(m, request);
  }
}

function connectedDeadlinePassed(m: ServedAccount): boolean {
  const resource = m.resource;
  return resource.state === "loaded" && resource.account.state === "connected" && msUntil(m, resource.account.expiresAt) === 0;
}

export async function signOutAccount(m: ServedAccount): Promise<ErrorCatalogCode | undefined> {
  const shown = pendingAccount(m)?.state;
  if (m.disposed || m.busy || shown !== "connected" && shown !== "expired") return undefined;
  const original = m.resource;
  const request = begin(m);
  const disconnect = { request, expiryDue: false };
  m.disconnecting = disconnect;
  try {
    const result = await requestSignOut(m);
    if (!isCurrent(m, request)) return undefined;
    if (result.state === "signed-out") {
      accept(m, { state: "signed-out" });
      return undefined;
    }
    if (result.state === "uncertain") await reread(m, request);
    return result.code;
  } catch {
    await reread(m, request);
    return UNAVAILABLE;
  } finally {
    if (m.disconnecting === disconnect) m.disconnecting = undefined;
    const deferred = m.resource === original && disconnect.expiryDue;
    if (isCurrent(m, request) && (deferred || connectedDeadlinePassed(m))) {
      m.expiry();
      void m.refresh();
    } else finish(m, request);
  }
}

async function afterCancelled(m: ServedAccount, request: number): Promise<void> {
  closePopup(m);
  const account = await queryAccount(m);
  if (!isCurrent(m, request)) return;
  if (account.state === "signing-in") problem(m, "uncertain", UNAVAILABLE, account);
  else if (account.state === "signed-out") accept(m, account);
  else await checkCompleted(m, request);
}

export async function cancelAccountSignIn(m: ServedAccount): Promise<void> {
  const pending = pendingAccount(m);
  if (m.disposed || m.cancelling !== undefined || pending?.state !== "signing-in") return;
  m.controller?.abort();
  m.refreshing = undefined;
  const request = m.cancelling = begin(m);
  scheduleSignInExpiry(m, pending.expiresAt, request);
  try {
    const result = await readWithDeadline(signal => m.client.cancelChatGptSignIn(pending.attemptId, signal), UNAVAILABLE);
    if (!isCurrent(m, request)) return;
    if (result.state === "cancelled") await afterCancelled(m, request);
    else await reconcileProblem(m, request, result.code, result.state);
  } catch { await reconcileProblem(m, request); }
  finally {
    if (m.cancelling === request) m.cancelling = undefined;
    finish(m, request);
  }
}
