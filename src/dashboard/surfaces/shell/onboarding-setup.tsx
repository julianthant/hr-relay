import { operatorFailureSentence } from "../../../models/failures/error-catalog.js";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, KeyRound } from "lucide-react";
import { Button, Panel, Dialog, DialogContent, DialogFooter } from "../../ds/ui.js";
import { duoSummary, reenrolFailure, type DuoConfirmationScope, type ServedOnboardingPort } from "./onboarding-model.js";
import { useServedDuoSetup, useStillWaiting } from "./onboarding-duo-model.js";
import { methodFailed } from "./onboarding-profile-state.js";
import { BusyButton } from "./onboarding-steps.js";
import { AppLockup } from "./app-lockup.js";
import "./onboarding-setup.css";

const methods = [["key", "Security key", "Use a security key or passkey with Duo."]] as const;
const statusLabels = { idle: "Not started", pending: "Waiting for Duo", complete: "Added", unknown: "Not confirmed", unavailable: "Unavailable" } as const;

function Notice({ failed, children }: { failed: boolean; children: ReactNode }) {
  return <p role={failed ? "alert" : "status"} className="setup-notice" data-tone={failed ? "failure" : "info"}>{children}</p>;
}

export function OnboardingSetup({ page, port }: { page: "fast" | "duo"; port: ServedOnboardingPort }) {
  const duo = page === "duo";
  const setup = useServedDuoSetup(port);
  const draft = port.onboarding;
  const methodState = draft?.methods[setup.method].state;
  const failedMethod = methodFailed(methodState);
  const summary = duoSummary(setup.methods, draft);
  const [confirmation, setConfirmation] = useState<DuoConfirmationScope>();
  const confirming = confirmation !== undefined && setup.matchesConfirmation(confirmation);
  useEffect(() => { if (confirmation !== undefined && !confirming) setConfirmation(undefined); }, [confirmation, confirming]);
  const dismissConfirmation = () => {
    if (confirmation !== undefined) setup.dismissConfirmation(confirmation);
    setConfirmation(undefined);
  };
  const [closing, setClosing] = useState<"complete" | "cancel">();
  const closeLatch = useRef(false);
  const [closeFailure, setCloseFailure] = useState<string>();
  const reenrolSwitch = port.reenrolSwitch;
  const closeReenrol = async (action: "complete" | "cancel") => {
    if (closeLatch.current || reenrolSwitch?.switching) return;
    closeLatch.current = true; setClosing(action); setCloseFailure(undefined);
    try { await port[action](); }
    catch (error) { setCloseFailure(`Duo setup not ${action === "complete" ? "switched" : "cancelled"}. ${reenrolFailure(error)}`); }
    finally { closeLatch.current = false; setClosing(undefined); }
  };
  const browser = draft?.browser;
  const reenrol = port.reenrol === true;
  const [reopening, setReopening] = useState(false);
  const [reopenFailure, setReopenFailure] = useState<string>();
  const reopen = async () => {
    if (reopening) return;
    setReopening(true); setReopenFailure(undefined);
    try { await port.reopenBrowser(); }
    catch (error) { setReopenFailure(reenrolFailure(error)); }
    finally { setReopening(false); }
  };
  const preparing = browser?.state === "opening" || browser?.state === "reopening" || browser?.state === "checking";
  const stillPreparing = useStillWaiting(preparing && browser !== undefined ? `${draft?.operationId}:${browser.state}:${browser.generation}` : undefined);
  const browserNotice = browser?.state === "failed" ? operatorFailureSentence(browser.code)
    : browser?.state === "closed" ? "The setup browser was closed. Select Reopen to continue."
    : preparing ? stillPreparing ? "Still preparing the setup browser…" : "Relay is preparing the setup browser." : undefined;
  const canReopen = browser?.state === "failed" || browser?.state === "closed";
  const statusReadFailed = port.unavailable === true && !failedMethod;
  const added = setup.methods.key;
  const selectionDisabled = setup.listening || draft !== undefined && Object.values(draft.methods).some(method => method.state === "pending");
  const instruction = failedMethod ? "In Duo, open Manage devices and remove any device you do not recognize, then add this one again."
    : added ? "Your security key is added. Go back to Relay to finish."
    : setup.listening ? "In Duo, add the matching device. Relay moves on once it sees it."
    : "In Duo, approve with your current method, then choose Other options and Manage devices.";
  const waitingAttempt = methodState === "pending" ? draft?.methods[setup.method].attemptId ?? setup.method : setup.listening ? setup.method : undefined;
  const stillWaiting = useStillWaiting(waitingAttempt === undefined ? undefined : `${draft?.operationId}:${waitingAttempt}`);
  const status = statusReadFailed ? "Relay could not read the setup status. It keeps trying."
    : !setup.connected ? "Open this window from Relay to continue."
    : setup.unavailable && !failedMethod ? "The Duo tab is closed. Reopen it to continue."
    : stillWaiting ? "Still waiting for Duo." : undefined;
  const switching = closing === "complete" || reenrolSwitch?.switching === true;
  const closingSetup = closing !== undefined || switching;
  const feedback = reenrolSwitch?.feedback ?? closeFailure;
  return <div className="hub-duo-setup">
    <a tabIndex={0} href="#setup-main" className="skip-link">Skip to setup</a>
    <header className="setup-brand"><AppLockup /><span>Duo setup</span></header>
    <main id="setup-main"><header className="heading"><h1>{reenrol ? "Set up Duo again" : "Set up Duo"}</h1><p>{instruction}</p></header>
      <ul className="method-list">{methods.map(([method, label, help]) => {
        const state = draft?.methods[method].state ?? (setup.methods[method] ? "complete" : setup.listening && setup.method === method ? "pending" : "idle");
        const complete = state === "complete";
        const selected = setup.method === method && !complete;
        return <li key={method}><Panel variant="card" selected={selected} tone={methodFailed(state) ? "danger" : "default"}>
          <button type="button" className="method-head" aria-pressed={selected} disabled={selectionDisabled || complete} onClick={() => { setup.cancel(); setup.setMethod(method); }}>
            <KeyRound className="icon" aria-hidden /><span className="method-name"><strong>{label}</strong><span>{help}</span></span>
            <span className="method-status" data-state={state}>{complete && <Check className="icon" aria-hidden />}{statusLabels[state]}</span>
          </button>
          {selected && <div className="method-actions">
            {canReopen && !statusReadFailed && <Button variant="secondary" size="lg" disabled={reopening} onClick={() => void reopen()}>{reopening ? "Reopening…" : "Reopen"}</Button>}
            <Button variant="secondary" size="lg" disabled={!setup.connected || canReopen} onClick={() => setup.open(false)}>Open Duo</Button>
            <Button variant="primary" size="lg" disabled={!setup.connected || statusReadFailed || failedMethod || canReopen || draft !== undefined && !setup.listening && methodState !== "idle"} onClick={async () => {
              if (duo) { const scope = await setup.start(method); if (scope) setConfirmation(scope); }
              else if (setup.listening) setup.cancel(); else setup.open(true);
            }}>{setup.listening && !duo ? "Stop" : "Add this device"}</Button>
          </div>}
        </Panel></li>;
      })}</ul>
      {statusReadFailed && <Notice failed>{status}</Notice>}
      {!statusReadFailed && browserNotice !== undefined && <Notice failed={canReopen}>{browserNotice}</Notice>}
      {reopenFailure !== undefined && reopenFailure !== browserNotice && <Notice failed>{reopenFailure}</Notice>}
      {!statusReadFailed && status !== undefined && browserNotice === undefined && <Notice failed={false}>{status}</Notice>}
    </main>
    <footer className="setup-footer">{feedback !== undefined && <Notice failed={!reenrolSwitch?.waiting}>{feedback}</Notice>}
      {reenrol ? <div className="action-row">
        <BusyButton variant="secondary" disabled={closingSetup} busy={closing === "cancel"} onClick={() => void closeReenrol("cancel")}>{closing === "cancel" ? "Cancelling…" : "Cancel setup"}</BusyButton>
        <BusyButton variant={added ? "primary" : "secondary"} disabled={!added || closingSetup || reenrolSwitch?.waiting} busy={switching} onClick={() => void closeReenrol("complete")}>{switching ? "Switching…" : "Use new key"}</BusyButton>
      </div>
        : <div className="action-row"><Button variant="secondary" size="lg" onClick={() => window.close()}>Close</Button><Button variant={added ? "primary" : "secondary"} size="lg" onClick={() => setup.returnToParent()}>Back to Relay</Button></div>}
    </footer>
    <span className="sr-only" role="status">{summary}</span>
    <Dialog open={confirming} onOpenChange={open => { if (!open) dismissConfirmation(); }}><DialogContent size="sm" title="Add security key?" description="Confirm once Duo shows the device as added."><DialogFooter><Button variant="secondary" onClick={dismissConfirmation}>Cancel</Button><Button variant="primary" onClick={() => {
        if (confirmation !== undefined) setup.confirm(confirmation);
        dismissConfirmation();
      }}>Device added</Button></DialogFooter></DialogContent></Dialog>
  </div>;
}
