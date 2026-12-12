import { useEffect, useRef, useState, type RefObject } from "react";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import type { ChatGptAccountPort, ChatGptAccountSnapshot } from "./chatgpt-account-model.js";

type Pending = "sign-in" | "cancel" | "sign-out";
export type AccountActions = ReturnType<typeof useAccountActions>;
type ActionContext = Readonly<{
  port: ChatGptAccountPort;
  mounted: RefObject<boolean>;
  locked: RefObject<boolean>;
  actionEpoch: RefObject<number>;
  actionFocus: RefObject<HTMLElement | null>;
  region: RefObject<HTMLDivElement | null>;
  setPending: (pending: Pending | undefined) => void;
  setError: (error: string | undefined) => void;
  setDisconnectError: (error: string | undefined) => void;
  setConfirming: (confirming: boolean) => void;
}>;

function begin(c: ActionContext, action: Pending): number | undefined {
  if (c.locked.current) return undefined;
  c.locked.current = true;
  c.setPending(action);
  c.setError(undefined);
  return ++c.actionEpoch.current;
}

function finish(c: ActionContext, request: number): void {
  if (request !== c.actionEpoch.current) return;
  c.locked.current = false;
  if (c.mounted.current) c.setPending(undefined);
}

async function performAction(c: ActionContext, action: "sign-in" | "cancel"): Promise<void> {
  if (c.locked.current) return;
  c.actionFocus.current = document.activeElement instanceof HTMLElement && c.region.current?.contains(document.activeElement)
    ? document.activeElement : null;
  const request = begin(c, action);
  if (request === undefined) return;
  try {
    if (action === "sign-in") await c.port.signIn({ usePlan: true });
    else await c.port.cancelSignIn();
  } catch {
    if (c.mounted.current && request === c.actionEpoch.current) c.setError(action === "cancel"
      ? "Sign-in cancellation could not be confirmed. Try again."
      : ERROR_CATALOG.CHATGPT_CONNECT_FAILED.text);
  } finally { finish(c, request); }
}

async function disconnectAccount(c: ActionContext): Promise<void> {
  c.setConfirming(false);
  const request = begin(c, "sign-out");
  if (request === undefined) return;
  c.setDisconnectError(undefined);
  try {
    const code = await c.port.signOut();
    if (code !== undefined && c.mounted.current) c.setDisconnectError(ERROR_CATALOG[code === "CHATGPT_AUTH_UNAVAILABLE" ? "CHATGPT_DISCONNECT_FAILED" : code].text);
  } catch {
    if (c.mounted.current) c.setDisconnectError(ERROR_CATALOG.CHATGPT_DISCONNECT_FAILED.text);
  } finally { finish(c, request); }
}

export function useAccountActions(port: ChatGptAccountPort, accountState: ChatGptAccountSnapshot["state"]) {
  const [pending, setPending] = useState<Pending>();
  const [error, setError] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const [disconnectError, setDisconnectError] = useState<string>();
  const [seenState, setSeenState] = useState(accountState);
  const mounted = useRef(false);
  const locked = useRef(false);
  const actionEpoch = useRef(0);
  const actionFocus = useRef<HTMLElement | null>(null);
  const region = useRef<HTMLDivElement>(null);
  if (seenState !== accountState) {
    setSeenState(accountState);
    if (accountState === "signing-in" || accountState === "sign-in-expired") { locked.current = false; setPending(undefined); }
  }
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (pending !== undefined) return;
    const previous = actionFocus.current;
    if (previous && !previous.isConnected && document.activeElement === document.body) {
      region.current?.querySelector<HTMLElement>("a,button:not([data-destructive])")?.focus();
    }
    actionFocus.current = null;
  }, [accountState, pending]);
  const context: ActionContext = { port, mounted, locked, actionEpoch, actionFocus, region, setPending, setError, setDisconnectError, setConfirming };
  const perform = (action: "sign-in" | "cancel") => performAction(context, action);
  const disconnect = () => disconnectAccount(context);
  return { pending, error, confirming, setConfirming, disconnectError, mounted, actionFocus, region, perform, disconnect };
}
