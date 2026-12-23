import { useRef, useState } from "react";
import type { AssistantAccessView, AssistantKeyChange } from "../../../../models/dashboard/chatgpt-account.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { DashboardClientError } from "../../../client/errors.js";
import type { ChatGptAccountPort } from "./chatgpt-account-model.js";

const KEY_FAILURES = ["CHATGPT_KEY_REFUSED", "CHATGPT_KEY_UNCHECKED", "CHATGPT_KEY_UNSAVED", "CHATGPT_KEY_FILE_REFUSED", "CHATGPT_KEY_NOT_REMOVED"] as const;

function keyFailure(error: unknown): string {
  const code = error instanceof DashboardClientError ? KEY_FAILURES.find(known => known === error.code) : undefined;
  return code === undefined ? "Could not confirm the change" : ERROR_CATALOG[code].text;
}

export function useAssistantKey(port: ChatGptAccountPort, access: AssistantAccessView | undefined, readOnly: boolean) {
  const [entering, setEntering] = useState(false);
  const [pending, setPending] = useState<AssistantKeyChange["action"]>();
  const [error, setError] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const connection = useRef<HTMLDivElement>(null);
  const usesKey = access?.mode === "api-key";
  const problem = access?.apiKeyProblem;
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
    connection, pending, error, problem: problem && ERROR_CATALOG[problem].text, confirming, setConfirming, enter,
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
