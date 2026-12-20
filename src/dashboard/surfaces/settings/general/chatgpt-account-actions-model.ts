import { useEffect, useRef, useState, type RefObject } from "react";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import type { ChatGptAccountPort, ChatGptAccountSnapshot } from "./chatgpt-account-model.js";

export type PendingAction = "sign-in" | "cancel" | "sign-out";
export type AccountActions = Readonly<{
  pending: PendingAction | undefined;
  error: string | undefined;
  disconnectError: string | undefined;
  signIn: () => void;
  cancel: () => void;
  disconnect: () => void;
  confirm: () => void;
}>;

function useMounted() {
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}

type FocusRef<T> = RefObject<T | null>;

function useRestoredFocus(accountState: string, pending: PendingAction | undefined, region: FocusRef<HTMLDivElement>, actionFocus: FocusRef<HTMLElement>) {
  useEffect(() => {
    if (pending !== undefined) return;
    const lost = actionFocus.current?.isConnected === false && document.activeElement === document.body;
    if (lost) region.current?.querySelector<HTMLElement>("a,button:not([data-destructive])")?.focus();
    actionFocus.current = null;
  }, [accountState, pending, region, actionFocus]);
}

export function useAccountActions(port: ChatGptAccountPort, accountState: ChatGptAccountSnapshot["state"], readOnly: boolean) {
  const [pending, setPending] = useState<PendingAction>();
  const [error, setError] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const [disconnectError, setDisconnectError] = useState<string>();
  const [seenState, setSeenState] = useState(accountState);
  const mounted = useMounted();
  const locked = useRef(false);
  const actionEpoch = useRef(0);
  const actionFocus = useRef<HTMLElement | null>(null);
  const region = useRef<HTMLDivElement>(null);
  useRestoredFocus(accountState, pending, region, actionFocus);
  if (readOnly && confirming) setConfirming(false);
  if (seenState !== accountState) {
    setSeenState(accountState);
    if (accountState === "signing-in" || accountState === "sign-in-expired") {
      locked.current = false;
      setPending(undefined);
    }
  }
  const run = async (action: PendingAction, work: () => Promise<void>, failed: (current: boolean) => void) => {
    if (readOnly || locked.current) return;
    locked.current = true;
    const request = ++actionEpoch.current;
    const active = document.activeElement;
    if (action !== "sign-out") actionFocus.current = active instanceof HTMLElement && region.current?.contains(active) ? active : null;
    setPending(action);
    setError(undefined);
    try { await work(); }
    catch { if (mounted.current) failed(request === actionEpoch.current); }
    finally {
      if (request === actionEpoch.current) {
        locked.current = false;
        if (mounted.current) setPending(undefined);
      }
    }
  };
  const actions: AccountActions = { pending, error, disconnectError, confirm: () => { if (!readOnly) setConfirming(true); },
    signIn: () => void run("sign-in", () => port.signIn({ usePlan: true }), current => { if (current) setError(ERROR_CATALOG.CHATGPT_CONNECT_FAILED.text); }),
    cancel: () => void run("cancel", () => port.cancelSignIn(), current => { if (current) setError("Sign-in cancellation could not be confirmed. Try again."); }),
    disconnect: () => {
      setConfirming(false);
      void run("sign-out", async () => {
        setDisconnectError(undefined);
        const code = await port.signOut();
        if (code !== undefined && mounted.current) setDisconnectError(ERROR_CATALOG[code === "CHATGPT_AUTH_UNAVAILABLE" ? "CHATGPT_DISCONNECT_FAILED" : code].text);
      }, () => setDisconnectError(ERROR_CATALOG.CHATGPT_DISCONNECT_FAILED.text));
    } };
  return [actions, confirming, setConfirming, region, actionFocus, mounted] as const;
}
