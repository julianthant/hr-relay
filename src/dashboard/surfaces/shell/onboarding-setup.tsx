import { operatorFailureSentence } from "../../../models/failures/error-catalog.js";
import { useRef, useState, type ReactNode } from "react";
import { Check, KeyRound, LoaderCircle } from "lucide-react";
import { Button, Panel, Dialog, DialogContent, DialogFooter } from "../../ds/ui.js";
import { duoSummary, useServedDuoSetup, useWaitStage, type DuoConfirmationScope, type ServedOnboardingPort } from "./onboarding-model.js";
import { AppLockup } from "./app-lockup.js";
import "./onboarding-setup.css";

const methods = [["key", "Security key", "Use a security key or passkey with Duo."]] as const;
const statusLabels = { idle: "Not started", pending: "Waiting for Duo", complete: "Added", unknown: "Not confirmed", unavailable: "Unavailable" } as const;

type Setup = ReturnType<typeof useServedDuoSetup>;
type Draft = ServedOnboardingPort["onboarding"];
type Browser = NonNullable<Draft>["browser"];
type Method = typeof methods[number][0];

function failureCode(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "PROFILE_DUO_REENROL_UNCERTAIN";
}

function useCloseReenrol(port: ServedOnboardingPort) {
  const [closing, setClosing] = useState<"complete" | "cancel">();
  const closeLatch = useRef(false);
  const [closeFailure, setCloseFailure] = useState<string>();
  const closeReenrol = async (action: "complete" | "cancel") => {
    if (closeLatch.current || port.reenrolSwitch?.switching) return;
    closeLatch.current = true; setClosing(action); setCloseFailure(undefined);
    try { await port[action](); }
    catch (error) {
      setCloseFailure(`${action === "complete" ? "Duo setup not switched" : "Duo setup not cancelled"}. ${operatorFailureSentence(failureCode(error))}`);
    } finally { closeLatch.current = false; setClosing(undefined); }
  };
  return { closing, closeFailure, closeReenrol };
}

function useReopen(port: ServedOnboardingPort) {
  const [reopening, setReopening] = useState(false);
  const [reopenFailure, setReopenFailure] = useState<string>();
  const reopen = async () => {
    if (reopening) return;
    setReopening(true); setReopenFailure(undefined);
    try { await port.reopenBrowser(); }
    catch (error) { setReopenFailure(operatorFailureSentence(failureCode(error))); }
    finally { setReopening(false); }
  };
  return { reopening, reopenFailure, reopen };
}

function useConfirmation(setup: Setup) {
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

function isPreparing(browser: Browser | undefined): boolean {
  return browser?.state === "opening" || browser?.state === "reopening" || browser?.state === "checking";
}

function browserNoticeText(browser: Browser | undefined, preparingStage: ReturnType<typeof useWaitStage>): string | undefined {
  if (browser?.state === "failed") return operatorFailureSentence(browser.code);
  if (browser?.state === "closed") return "The setup browser was closed. Select Reopen to continue.";
  if (!isPreparing(browser)) return undefined;
  return preparingStage === "still" ? "Still preparing the setup browser…" : "Relay is preparing the setup browser.";
}

function instructionText(failedMethod: boolean, added: boolean, listening: boolean): string {
  if (failedMethod) return "In Duo, open Manage devices and remove any device you do not recognize, then add this one again.";
  if (added) return "Your security key is added. Go back to Relay to finish.";
  return listening ? "In Duo, add the matching device. Relay moves on once it sees it." : "In Duo, approve with your current method, then choose Other options and Manage devices.";
}

function statusText(setup: Setup, statusReadFailed: boolean, failedMethod: boolean, waitStage: ReturnType<typeof useWaitStage>): string | undefined {
  if (statusReadFailed) return "Relay could not read the setup status. It keeps trying.";
  if (!setup.connected) return "Open this window from Relay to continue.";
  if (setup.unavailable && !failedMethod) return "The Duo tab is closed. Reopen it to continue.";
  return waitStage === "still" ? "Still waiting for Duo." : undefined;
}

function waitingAttemptOf(setup: Setup, draft: Draft, methodState: string | undefined): string | undefined {
  if (methodState === "pending") return draft?.methods[setup.method].attemptId ?? setup.method;
  return setup.listening ? setup.method : undefined;
}

function methodState(setup: Setup, draft: Draft, method: Method): keyof typeof statusLabels {
  return draft?.methods[method].state ?? (setup.methods[method] ? "complete" : setup.listening && setup.method === method ? "pending" : "idle");
}

type MethodRowProps = Readonly<{ method: Method; label: string; help: string; setup: Setup; draft: Draft; selectionDisabled: boolean; actions: ReactNode }>;

function MethodRow({ method, label, help, setup, draft, selectionDisabled, actions }: MethodRowProps) {
  const state = methodState(setup, draft, method);
  const complete = state === "complete";
  const selected = setup.method === method && !complete;
  return <li><Panel variant="card" selected={selected} tone={state === "unknown" || state === "unavailable" ? "danger" : "default"}>
    <button type="button" className="method-head" aria-pressed={selected} disabled={selectionDisabled || complete} onClick={() => { setup.cancel(); setup.setMethod(method); }}>
      <KeyRound className="icon" aria-hidden /><MethodName label={label} help={help} />
      <span className="method-status" data-state={state}>{complete && <Check className="icon" aria-hidden />}{statusLabels[state]}</span>
    </button>
    {selected && actions}
  </Panel></li>;
}

function MethodName({ label, help }: { label: string; help: string }) {
  return <span className="method-name"><strong>{label}</strong><span>{help}</span></span>;
}

type ActionsProps = Readonly<{ method: Method; duo: boolean; setup: Setup; reopen: ReturnType<typeof useReopen>; canReopen: boolean; showReopen: boolean; addDisabled: boolean; onConfirm: (scope: DuoConfirmationScope) => void }>;

function MethodActions({ method, duo, setup, reopen, canReopen, showReopen, addDisabled, onConfirm }: ActionsProps) {
  const add = async () => {
    if (duo) { const scope = await setup.start(method); if (scope) onConfirm(scope); }
    else if (setup.listening) setup.cancel(); else setup.open(true);
  };
  return <div className="method-actions">
    {showReopen && <Button variant="secondary" size="lg" disabled={reopen.reopening} onClick={() => void reopen.reopen()}>{reopen.reopening ? "Reopening…" : "Reopen"}</Button>}
    <Button variant="secondary" size="lg" disabled={!setup.connected || canReopen} onClick={() => setup.open(false)}>Open Duo</Button>
    <Button variant="primary" size="lg" disabled={addDisabled} onClick={add}>{setup.listening && !duo ? "Stop" : "Add this device"}</Button>
  </div>;
}

function SetupNotices({ statusReadFailed, status, browserNotice, canReopen, reopenFailure }: { statusReadFailed: boolean; status: string | undefined; browserNotice: string | undefined; canReopen: boolean; reopenFailure: string | undefined }) {
  return <>
    {statusReadFailed && <p role="alert" className="setup-notice" data-tone="failure">{status}</p>}
    {!statusReadFailed && browserNotice !== undefined && <p role={canReopen ? "alert" : "status"} className="setup-notice" data-tone={canReopen ? "failure" : "info"}>{browserNotice}</p>}
    {reopenFailure !== undefined && reopenFailure !== browserNotice && <p role="alert" className="setup-notice" data-tone="failure">{reopenFailure}</p>}
    {!statusReadFailed && status !== undefined && browserNotice === undefined && <p role="status" className="setup-notice" data-tone="info">{status}</p>}
  </>;
}

function Spinner() {
  return <LoaderCircle aria-hidden className="icon animate-spin motion-reduce:animate-none" />;
}

function SetupFooter({ port, added, setup, close }: { port: ServedOnboardingPort; added: boolean; setup: Setup; close: ReturnType<typeof useCloseReenrol> }) {
  const reenrolSwitch = port.reenrolSwitch;
  const { closing } = close;
  const switching = closing === "complete" || reenrolSwitch?.switching === true;
  const closingSetup = closing !== undefined || switching;
  const feedback = reenrolSwitch?.feedback ?? close.closeFailure;
  const cancelling = closing === "cancel";
  return <footer className="setup-footer">{feedback !== undefined && <p role={reenrolSwitch?.waiting ? "status" : "alert"} className="setup-notice" data-tone={reenrolSwitch?.waiting ? "info" : "failure"}>{feedback}</p>}
    {port.reenrol === true ? <div className="action-row"><Button variant="secondary" size="lg" disabled={closingSetup} aria-busy={cancelling || undefined} onClick={() => void close.closeReenrol("cancel")}>{cancelling && <Spinner />}{cancelling ? "Cancelling…" : "Cancel setup"}</Button><Button variant={added ? "primary" : "secondary"} size="lg" disabled={!added || closingSetup || reenrolSwitch?.waiting} aria-busy={switching || undefined} onClick={() => void close.closeReenrol("complete")}>{switching && <Spinner />}{switching ? "Switching…" : "Use new key"}</Button></div>
      : <div className="action-row"><Button variant="secondary" size="lg" onClick={() => window.close()}>Close</Button><Button variant={added ? "primary" : "secondary"} size="lg" onClick={() => setup.returnToParent()}>Back to Relay</Button></div>}
  </footer>;
}

function preparingKey(draft: Draft, browser: Browser | undefined): string | undefined {
  return isPreparing(browser) && browser !== undefined ? `${draft?.operationId}:${browser.state}:${browser.generation}` : undefined;
}

function reopenable(browser: Browser | undefined): boolean {
  return browser?.state === "failed" || browser?.state === "closed";
}

function hasPendingMethod(draft: Draft): boolean {
  return draft !== undefined && Object.values(draft.methods).some(method => method.state === "pending");
}

function addBlocked(setup: Setup, draft: Draft, flags: { statusReadFailed: boolean; failedMethod: boolean; canReopen: boolean; methodState: string | undefined }): boolean {
  if (!setup.connected || flags.statusReadFailed || flags.failedMethod || flags.canReopen) return true;
  return draft !== undefined && !setup.listening && flags.methodState !== "idle";
}

export function OnboardingSetup({ page, port }: { page: "fast" | "duo"; port: ServedOnboardingPort }) {
  const duo = page === "duo";
  const setup = useServedDuoSetup(port);
  const draft = port.onboarding;
  const methodStateNow = draft?.methods[setup.method].state;
  const failedMethod = methodStateNow === "unknown" || methodStateNow === "unavailable";
  const confirmation = useConfirmation(setup);
  const close = useCloseReenrol(port);
  const reopen = useReopen(port);
  const browser = draft?.browser;
  const preparingStage = useWaitStage(preparingKey(draft, browser));
  const browserNotice = browserNoticeText(browser, preparingStage);
  const canReopen = reopenable(browser);
  const statusReadFailed = port.unavailable === true && !failedMethod;
  const added = setup.methods.key;
  const selectionDisabled = setup.listening || hasPendingMethod(draft);
  const waitingAttempt = waitingAttemptOf(setup, draft, methodStateNow);
  const waitStage = useWaitStage(waitingAttempt === undefined ? undefined : `${draft?.operationId}:${waitingAttempt}`);
  const status = statusText(setup, statusReadFailed, failedMethod, waitStage);
  const addDisabled = addBlocked(setup, draft, { statusReadFailed, failedMethod, canReopen, methodState: methodStateNow });
  return <div className="hub-duo-setup">
    <a tabIndex={0} href="#setup-main" className="skip-link">Skip to setup</a>
    <header className="setup-brand"><AppLockup /><span>Duo setup</span></header>
    <main id="setup-main"><header className="heading"><h1>{port.reenrol === true ? "Set up Duo again" : "Set up Duo"}</h1><p>{instructionText(failedMethod, added, setup.listening)}</p></header>
      <ul className="method-list">{methods.map(([method, label, help]) => <MethodRow key={method} method={method} label={label} help={help} setup={setup} draft={draft} selectionDisabled={selectionDisabled} actions={<MethodActions method={method} duo={duo} setup={setup} reopen={reopen} canReopen={canReopen} showReopen={canReopen && !statusReadFailed} addDisabled={addDisabled} onConfirm={confirmation.setConfirmation} />} />)}</ul>
      <SetupNotices statusReadFailed={statusReadFailed} status={status} browserNotice={browserNotice} canReopen={canReopen} reopenFailure={reopen.reopenFailure} />
    </main>
    <SetupFooter port={port} added={added} setup={setup} close={close} />
    <span className="sr-only" role="status">{duoSummary(setup.methods, draft)}</span>
    <Dialog open={confirmation.confirming} onOpenChange={open => { if (!open) confirmation.dismiss(); }}><DialogContent size="sm" title="Add security key?" description="Confirm once Duo shows the device as added."><DialogFooter><Button variant="secondary" onClick={confirmation.dismiss}>Cancel</Button><Button variant="primary" onClick={confirmation.confirm}>Device added</Button></DialogFooter></DialogContent></Dialog>
  </div>;
}
