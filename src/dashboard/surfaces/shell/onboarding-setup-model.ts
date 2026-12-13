import { useRef, useState } from "react";
import { operatorFailureSentence } from "../../../models/failures/error-catalog.js";
import type { DuoConfirmationScope, ServedOnboardingPort, useServedDuoSetup } from "./onboarding-model.js";

type Setup = ReturnType<typeof useServedDuoSetup>;

function failureCode(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "PROFILE_DUO_REENROL_UNCERTAIN";
}

export function useCloseReenrol(port: ServedOnboardingPort) {
  const [closing, setClosing] = useState<"complete" | "cancel">();
  const closeLatch = useRef(false);
  const [closeFailure, setCloseFailure] = useState<string>();
  const closeReenrol = async (action: "complete" | "cancel") => {
    if (closeLatch.current || port.reenrolSwitch?.switching) return;
    closeLatch.current = true;
    setClosing(action);
    setCloseFailure(undefined);
    try { await port[action](); }
    catch (error) {
      setCloseFailure(`${action === "complete" ? "Duo setup not switched" : "Duo setup not cancelled"}. ${operatorFailureSentence(failureCode(error))}`);
    } finally {
      closeLatch.current = false;
      setClosing(undefined);
    }
  };
  return { closing, closeFailure, closeReenrol };
}

export function useReopen(port: ServedOnboardingPort) {
  const [reopening, setReopening] = useState(false);
  const [reopenFailure, setReopenFailure] = useState<string>();
  const reopen = async () => {
    if (reopening) return;
    setReopening(true);
    setReopenFailure(undefined);
    try { await port.reopenBrowser(); }
    catch (error) { setReopenFailure(operatorFailureSentence(failureCode(error))); }
    finally { setReopening(false); }
  };
  return { reopening, reopenFailure, reopen };
}

export function useConfirmation(setup: Setup) {
  const [confirmation, setConfirmation] = useState<DuoConfirmationScope>();
  const confirming = confirmation !== undefined && setup.matchesConfirmation(confirmation);
  if (confirmation !== undefined && !confirming) setConfirmation(undefined);
  const dismiss = () => {
    if (confirmation !== undefined) setup.dismissConfirmation(confirmation);
    setConfirmation(undefined);
  };
  const confirm = () => {
    if (confirmation !== undefined) setup.confirm(confirmation);
    dismiss();
  };
  return { confirming, setConfirmation, dismiss, confirm };
}
