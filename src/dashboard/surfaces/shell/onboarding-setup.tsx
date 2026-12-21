import { operatorFailureSentence } from "../../../models/failures/error-catalog.js";
import type { ReactNode } from "react";
import { Check, KeyRound } from "lucide-react";
import { Button, Panel, Dialog, DialogContent, DialogFooter } from "../../ds/ui.js";
import { duoSummary, type DuoConfirmationScope, type ServedOnboardingPort } from "./onboarding-model.js";
import { useServedDuoSetup, useStillWaiting } from "./onboarding-duo-model.js";
import { methodFailed } from "./onboarding-profile-state.js";
import { BusyButton, CancelInterruptedSetup } from "./onboarding-steps.js";
import { useCloseReenrol, useConfirmation, useReopen } from "./onboarding-setup-model.js";
import { AppLockup } from "./app-lockup.js";
import type { ProfileOnboardingState } from "../../../models/profiles/public-profile.js";
import "./onboarding-setup.css";

const methods = [["key", "Security key", "Use a security key or passkey with Duo."]] as const;
const statusLabels = { idle: "Not started", pending: "Waiting for Duo", complete: "Added", unknown: "Not confirmed", unavailable: "Unavailable" } as const;

type Setup = ReturnType<typeof useServedDuoSetup>;
type Draft = ProfileOnboardingState | undefined;
type SetupBrowser = NonNullable<Draft>["browser"];
type Method = typeof methods[number][0];

function isPreparing(browser: SetupBrowser | undefined): boolean {
  return browser?.state === "opening" || browser?.state === "reopening" || browser?.state === "checking";
}

function browserNoticeText(browser: SetupBrowser | undefined, stillPreparing: boolean): string | undefined {
  if (browser?.state === "failed") return operatorFailureSentence(browser.code);
  if (browser?.state === "closed") return "The setup browser was closed. Select Reopen to continue.";
  if (!isPreparing(browser)) return undefined;
  return stillPreparing ? "Still preparing the setup browser…" : "Relay is preparing the setup browser.";
}

function instructionText(failedMethod: boolean, added: boolean, listening: boolean): string {
  if (failedMethod) return "In Duo, open Manage devices and remove any device you do not recognize, then add this one again.";
  if (added) return "Your security key is added. Go back to Relay to finish.";
  return listening ? "In Duo, add the matching device. Relay moves on once it sees it." : "In Duo, approve with your current method, then choose Other options and Manage devices.";
}

function statusText(setup: Setup, statusReadFailed: boolean, stillWaiting: boolean): string | undefined {
  if (statusReadFailed) return "Relay could not read the setup status. It keeps trying.";
  if (!setup.connected) return "Open this window from Relay to continue.";
  if (setup.pending === "portal") return "Opening Duo…";
  return stillWaiting ? "Still waiting for Duo." : undefined;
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
  return <li><Panel variant="card" selected={selected} tone={methodFailed(state) ? "danger" : "default"}>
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

type ActionsProps = Readonly<{
  method: Method; duo: boolean; setup: Setup; reopen: ReturnType<typeof useReopen>; browserOpen: boolean; showReopen: boolean; addDisabled: boolean;
  onConfirm: (scope: DuoConfirmationScope) => void;
}>;

function MethodActions({ method, duo, setup, reopen, browserOpen, showReopen, addDisabled, onConfirm }: ActionsProps) {
  const add = async () => {
    if (duo) {
      const scope = await setup.start(method);
      if (scope) onConfirm(scope);
    }
    else if (setup.listening) setup.cancel(); else setup.open(true);
  };
  return <div className="method-actions">
    {showReopen && <Button variant="secondary" size="lg" disabled={reopen.reopening || setup.pending !== undefined} onClick={event => void reopen.reopen(event.currentTarget)}>{reopen.reopening ? "Reopening…" : "Reopen"}</Button>}
    <Button ref={reopen.openDuo} variant="secondary" size="lg" disabled={!setup.connected || !browserOpen || setup.pending !== undefined} onClick={() => setup.open(false)}>Open Duo</Button>
    <Button variant="primary" size="lg" disabled={addDisabled} onClick={add}>{setup.listening && !duo ? "Stop" : "Add this device"}</Button>
  </div>;
}

function focusRecovery(notice: HTMLParagraphElement | null): void {
  notice?.focus();
}

function Notice({ failed, recovery, children }: { failed: boolean; recovery?: boolean | undefined; children: ReactNode }) {
  return <p role={failed ? "alert" : "status"} className="setup-notice" data-tone={failed ? "failure" : "info"}
    ref={recovery ? focusRecovery : undefined} tabIndex={recovery ? -1 : undefined}>{children}</p>;
}

type NoticesProps = {
  statusReadFailed: boolean; status: string | undefined; browserNotice: string | undefined;
  canReopen: boolean; reopenFailure: string | undefined; actionFailure: string | undefined;
};

function SetupNotices({ statusReadFailed, status, browserNotice, canReopen, reopenFailure, actionFailure }: NoticesProps) {
  return <>
    {statusReadFailed && <Notice failed>{status}</Notice>}
    {!statusReadFailed && browserNotice !== undefined && <Notice failed={canReopen}>{browserNotice}</Notice>}
    {reopenFailure !== undefined && reopenFailure !== browserNotice && <Notice failed>{reopenFailure}</Notice>}
    {!canReopen && actionFailure !== undefined && <Notice failed>{actionFailure}</Notice>}
    {!statusReadFailed && status !== undefined && browserNotice === undefined && <Notice failed={false}>{status}</Notice>}
  </>;
}

type Close = ReturnType<typeof useCloseReenrol>;

function ReenrolActions({ port, added, close }: { port: ServedOnboardingPort; added: boolean; close: Close }) {
  const reenrolSwitch = port.reenrolSwitch;
  const switching = close.closing === "complete" || reenrolSwitch?.switching === true;
  const closingSetup = close.closing !== undefined || switching || reenrolSwitch?.held === true;
  const cancelling = close.closing === "cancel";
  return <div className="action-row">
    <BusyButton variant="secondary" disabled={closingSetup} busy={cancelling} onClick={() => void close.closeReenrol("cancel")}>{cancelling ? "Cancelling…" : "Cancel setup"}</BusyButton>
    <BusyButton variant={added ? "primary" : "secondary"} disabled={!added || closingSetup || reenrolSwitch?.waiting} busy={switching}
      onClick={() => void close.closeReenrol("complete")}>{port.firstSetup ? switching ? "Saving…" : "Use this key" : switching ? "Switching…" : "Use new key"}</BusyButton>
  </div>;
}

function SetupFooter({ port, added, setup, close }: { port: ServedOnboardingPort; added: boolean; setup: Setup; close: Close }) {
  const waiting = port.reenrolSwitch?.waiting === true;
  const feedback = port.reenrolSwitch?.feedback ?? close.closeFailure;
  return <footer className="setup-footer">{feedback !== undefined && <Notice failed={!waiting} recovery={port.reenrolSwitch?.held}>{feedback}</Notice>}
    {port.reenrol === true ? <ReenrolActions port={port} added={added} close={close} />
      : <div className="action-row"><Button variant="secondary" size="lg" onClick={() => window.close()}>Close</Button><Button variant={added ? "primary" : "secondary"} size="lg" onClick={() => setup.returnToParent()}>Back to Relay</Button></div>}
  </footer>;
}

function preparingKey(draft: Draft, browser: SetupBrowser | undefined): string | undefined {
  return isPreparing(browser) && browser !== undefined ? `${draft?.operationId}:${browser.state}:${browser.generation}` : undefined;
}

function reopenable(browser: SetupBrowser | undefined): boolean {
  return browser?.state === "failed" || browser?.state === "closed";
}

function hasPendingMethod(draft: Draft): boolean {
  return draft !== undefined && Object.values(draft.methods).some(method => method.state === "pending");
}

function addBlocked(setup: Setup, draft: Draft, flags: { statusReadFailed: boolean; failedMethod: boolean; browserOpen: boolean; methodState: string | undefined }): boolean {
  if (!setup.connected || flags.statusReadFailed || flags.failedMethod || !flags.browserOpen || setup.pending !== undefined) return true;
  return draft !== undefined && !setup.listening && flags.methodState !== "idle";
}

export function OnboardingSetup({ page, port }: { page: "fast" | "duo"; port: ServedOnboardingPort }) {
  return port.cancelOnly ? <CancelInterruptedSetup port={port} /> : <DuoCeremony page={page} port={port} />;
}

function focusSetupHeading(heading: HTMLHeadingElement | null): void {
  if (heading && document.activeElement === document.body) heading.focus();
}

function DuoCeremony({ page, port }: { page: "fast" | "duo"; port: ServedOnboardingPort }) {
  const duo = page === "duo";
  const setup = useServedDuoSetup(port);
  const draft = port.onboarding;
  const methodStateNow = draft?.methods[setup.method].state;
  const failedMethod = methodFailed(methodStateNow);
  const confirmation = useConfirmation(setup);
  const close = useCloseReenrol(port);
  const reopen = useReopen(port);
  const browser = draft?.browser;
  const stillPreparing = useStillWaiting(preparingKey(draft, browser));
  const browserNotice = browserNoticeText(browser, stillPreparing);
  const canReopen = reopenable(browser);
  const browserOpen = browser?.state === "open" && !reopen.reopening;
  const statusReadFailed = port.unavailable === true && !failedMethod;
  const added = setup.methods.key;
  const selectionDisabled = setup.pending !== undefined || setup.listening || hasPendingMethod(draft);
  const waitingAttempt = waitingAttemptOf(setup, draft, methodStateNow);
  const stillWaiting = useStillWaiting(waitingAttempt === undefined ? undefined : `${draft?.operationId}:${waitingAttempt}`);
  const status = statusText(setup, statusReadFailed, stillWaiting);
  const addDisabled = addBlocked(setup, draft, { statusReadFailed, failedMethod, browserOpen, methodState: methodStateNow });
  return <div className="hub-duo-setup" ref={reopen.attachCeremony}>
    <a tabIndex={0} href="#setup-main" className="skip-link">Skip to setup</a>
    <header className="setup-brand"><AppLockup /><span>Duo setup</span></header>
    <main id="setup-main" ref={reopen.restoreFocus}><header className="heading">
      <h1 tabIndex={-1} ref={port.firstSetup ? focusSetupHeading : undefined}>
        {port.reenrol && !port.firstSetup ? "Set up Duo again" : "Set up Duo"}
      </h1>
      <p>{instructionText(failedMethod, added, setup.listening)}</p></header>
      <ul className="method-list">{methods.map(([method, label, help]) => <MethodRow key={method} method={method} label={label} help={help} setup={setup} draft={draft}
        selectionDisabled={selectionDisabled} actions={<MethodActions method={method} duo={duo} setup={setup} reopen={reopen} browserOpen={browserOpen}
          showReopen={canReopen && !statusReadFailed} addDisabled={addDisabled} onConfirm={confirmation.setConfirmation} />} />)}</ul>
      <SetupNotices statusReadFailed={statusReadFailed} status={status} browserNotice={browserNotice} canReopen={canReopen} reopenFailure={reopen.reopenFailure} actionFailure={setup.failure} />
    </main>
    <SetupFooter port={port} added={added} setup={setup} close={close} />
    <span className="sr-only" role="status">{duoSummary(setup.methods, draft)}</span>
    <Dialog open={confirmation.confirming} onOpenChange={open => { if (!open) confirmation.dismiss(); }}>
      <DialogContent size="sm" title="Add security key?" description="Confirm once Duo shows the device as added.">
        <DialogFooter><Button variant="secondary" onClick={confirmation.dismiss}>Cancel</Button><Button variant="primary" onClick={confirmation.confirm}>Device added</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </div>;
}
