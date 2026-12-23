import { useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { AssistantAccessView, AssistantKeyChange } from "../../../../models/dashboard/chatgpt-account.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { DashboardClientError } from "../../../client/errors.js";
import type { ChatGptAccountPort } from "./chatgpt-account-model.js";

const KEY_FAILURES = ["CHATGPT_KEY_REFUSED", "CHATGPT_KEY_UNCHECKED", "CHATGPT_KEY_UNSAVED", "CHATGPT_KEY_FILE_REFUSED", "CHATGPT_KEY_NOT_REMOVED"] as const;

type KeyFailure = (typeof KEY_FAILURES)[number] | "unconfirmed";

const FIRST_CONTROL = "input,button", REMOVE = "button[data-destructive]";

function keyFailure(error: unknown): KeyFailure {
  const code = error instanceof DashboardClientError ? KEY_FAILURES.find(known => known === error.code) : undefined;
  return code ?? "unconfirmed";
}

function failureText(failure: KeyFailure | undefined): string | undefined {
  if (failure === undefined) return undefined;
  return failure === "unconfirmed" ? "Could not confirm the change" : ERROR_CATALOG[failure].text;
}

function useLostFocus() {
  const connection = useRef<HTMLDivElement>(null), row = useRef<HTMLDivElement>(null);
  const find = (region: RefObject<HTMLDivElement | null>, control: string) => region.current?.querySelector<HTMLElement>(control);
  const restore = (control?: string) => {
    const active = document.activeElement;
    const lost = active === null || active === document.body || active.closest('[role="dialog"][data-state="closed"]') !== null;
    if (!lost) return;
    const next = control === undefined ? undefined : find(row, control);
    (next ?? find(connection, "input:checked"))?.focus();
  };
  return { connection, row, restore };
}

export function useAssistantKey(port: ChatGptAccountPort, access: AssistantAccessView | undefined, readOnly: boolean) {
  const [entering, setEntering] = useState(false);
  const [pending, setPending] = useState<AssistantKeyChange["action"]>();
  const [failure, setFailure] = useState<KeyFailure>();
  const [confirming, setConfirming] = useState(false);
  const { connection, row, restore } = useLostFocus();
  const usesKey = access?.mode === "api-key";
  const problem = access?.apiKeyProblem;
  const enter = (open: boolean) => {
    setEntering(open);
    setFailure(undefined);
  };
  const change = async (request: AssistantKeyChange) => {
    if (readOnly || pending !== undefined || port.changeAssistantKey === undefined) return;
    setPending(request.action);
    setFailure(undefined);
    let failed: KeyFailure | undefined;
    try { await port.changeAssistantKey(request); }
    catch (error) { failed = keyFailure(error); }
    flushSync(() => {
      setPending(undefined);
      setFailure(failed);
      if (failed === undefined) setEntering(false);
    });
    if (failed === undefined) return restore();
    const control = request.action === "remove" ? REMOVE : FIRST_CONTROL;
    restore(control);
    void port.refresh?.().then(() => restore(control));
  };
  return {
    connection, row, pending, error: failureText(failure), refused: failure === "CHATGPT_KEY_REFUSED",
    problem: problem && ERROR_CATALOG[problem].text, confirming, setConfirming, enter,
    typed: () => setFailure(undefined),
    cancel: () => {
      flushSync(() => enter(false));
      restore(FIRST_CONTROL);
    },
    questionClosed: () => restore(REMOVE),
    shown: access !== undefined && (usesKey || entering),
    saved: usesKey && access.apiKeyAvailable,
    editing: problem === undefined && (entering || !(usesKey && access.apiKeyAvailable)),
    save: (key: string) => { void change({ action: "save", key }); },
    remove: () => {
      setConfirming(false);
      void change({ action: "remove" });
    },
  };
}

export type AssistantKeyEntry = ReturnType<typeof useAssistantKey>;
