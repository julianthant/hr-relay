import { useRef, useState } from "react";
import type { AssistantAccessView, AssistantKeyChange } from "../../../../models/dashboard/chatgpt-account.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { DashboardClientError } from "../../../client/errors.js";
import type { ChatGptAccountPort } from "./chatgpt-account-model.js";

export const ASSISTANT_CHANGE_UNCONFIRMED = "Couldn’t confirm the change.";

function keyFailure(error: unknown): string {
  const code = error instanceof DashboardClientError ? error.code : undefined;
  if (code === "CHATGPT_KEY_REFUSED" || code === "CHATGPT_KEY_UNCHECKED" || code === "CHATGPT_KEY_UNSAVED") return ERROR_CATALOG[code].text;
  return ASSISTANT_CHANGE_UNCONFIRMED;
}

export function useAssistantKey(port: ChatGptAccountPort, access: AssistantAccessView | undefined, readOnly: boolean) {
  const [entering, setEntering] = useState(false);
  const [pending, setPending] = useState<AssistantKeyChange["action"]>();
  const [error, setError] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const connection = useRef<HTMLDivElement>(null);
  const usesKey = access?.mode === "api-key";
  const enter = (open: boolean) => {
    setEntering(open);
    setError(undefined);
  };
  const change = async (request: AssistantKeyChange) => {
    if (readOnly || pending !== undefined || port.changeAssistantKey === undefined) return;
    setPending(request.action);
    setError(undefined);
    try {
      await port.changeAssistantKey(request);
      setEntering(false);
      connection.current?.querySelector<HTMLInputElement>("input:checked")?.focus();
    } catch (failure) {
      setError(keyFailure(failure));
      void port.refresh?.();
    } finally { setPending(undefined); }
  };
  return {
    connection, pending, error, confirming, setConfirming, enter,
    shown: access !== undefined && (usesKey || entering),
    saved: usesKey && access.apiKeyAvailable,
    editing: entering || !(usesKey && access.apiKeyAvailable),
    save: (key: string) => { void change({ action: "save", key }); },
    remove: () => { void change({ action: "remove" }); },
  };
}

export type AssistantKeyEntry = ReturnType<typeof useAssistantKey>;
