import { useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { AssistantKeyChangeSchema, type AssistantAccessView, type AssistantKeyChange } from "../../../../models/dashboard/chatgpt-account.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { DashboardClientError } from "../../../client/errors.js";
import type { ChatGptAccountPort } from "./chatgpt-account-model.js";

const KEY_FAILURES = ["CHATGPT_KEY_REFUSED", "CHATGPT_KEY_UNCHECKED", "CHATGPT_KEY_UNSAVED", "CHATGPT_KEY_FILE_REFUSED", "CHATGPT_KEY_NOT_REMOVED"] as const;

type KeyFailure = (typeof KEY_FAILURES)[number] | "unconfirmed";

const FIRST_CONTROL = "input,button", REMOVE = "button[data-destructive]";
const AFTER_FAILURE = { save: FIRST_CONTROL, remove: REMOVE } as const;

function keyFailure(error: unknown): KeyFailure {
  const code = error instanceof DashboardClientError ? KEY_FAILURES.find(known => known === error.code) : undefined;
  return code ?? "unconfirmed";
}

function failureText(failure: KeyFailure | undefined): string | undefined {
  if (failure === undefined) return undefined;
  return failure === "unconfirmed" ? "Could not confirm the change" : ERROR_CATALOG[failure].text;
}

async function sendChange(send: NonNullable<ChatGptAccountPort["changeAssistantKey"]>, request: AssistantKeyChange): Promise<KeyFailure | undefined> {
  try { await send(request); }
  catch (error) { return keyFailure(error); }
  return undefined;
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
  const follow = () => {
    let clicked = false;
    const click = () => { clicked = true; };
    document.addEventListener("pointerdown", click, true);
    return {
      restore: (control?: string) => { if (!clicked) restore(control); },
      stop: () => document.removeEventListener("pointerdown", click, true),
    };
  };
  return { connection, row, restore, follow };
}

async function settleFocus(focus: ReturnType<ReturnType<typeof useLostFocus>["follow"]>, control: string | undefined, refresh: ChatGptAccountPort["refresh"]) {
  try {
    focus.restore(control);
    if (control === undefined) return;
    await refresh?.();
    flushSync(() => undefined);
    focus.restore(control);
  } finally { focus.stop(); }
}

export function useAssistantKey(port: ChatGptAccountPort, access: AssistantAccessView | undefined, readOnly: boolean) {
  const [entering, setEntering] = useState(false);
  const [pending, setPending] = useState<AssistantKeyChange["action"]>();
  const [failure, setFailure] = useState<KeyFailure>();
  const [confirming, setConfirming] = useState(false);
  const { connection, row, restore, follow } = useLostFocus();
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
    const focus = follow(), failed = await sendChange(port.changeAssistantKey, request);
    flushSync(() => {
      setPending(undefined);
      setFailure(failed);
      if (failed === undefined) setEntering(false);
    });
    await settleFocus(focus, failed && AFTER_FAILURE[request.action], port.refresh);
  };
  return {
    connection, row, entering, pending, error: failureText(failure), refused: failure === "CHATGPT_KEY_REFUSED",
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
    save: (key: string) => {
      const request = AssistantKeyChangeSchema.safeParse({ action: "save", key });
      if (!request.success || /\s/u.test(key)) setFailure("CHATGPT_KEY_REFUSED");
      else void change(request.data);
    },
    remove: () => {
      setConfirming(false);
      void change({ action: "remove" });
    },
  };
}

export type AssistantKeyEntry = ReturnType<typeof useAssistantKey>;
