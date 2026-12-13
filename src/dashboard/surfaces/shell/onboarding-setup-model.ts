import { useRef, useState } from "react";
import { reenrolFailure, type DuoConfirmationScope, type ServedOnboardingPort } from "./onboarding-model.js";
import type { useServedDuoSetup } from "./onboarding-duo-model.js";

type Setup = ReturnType<typeof useServedDuoSetup>;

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
      setCloseFailure(`Duo setup not ${action === "complete" ? "switched" : "cancelled"}. ${reenrolFailure(error)}`);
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
    catch (error) { setReopenFailure(reenrolFailure(error)); }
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
