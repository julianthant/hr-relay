import { operatorFailureSentence } from "../../../models/failures/error-catalog.js";
import type { ReactNode } from "react";
import { Check, KeyRound } from "lucide-react";
import { Button, Dialog, DialogContent, DialogFooter } from "../../ds/ui.js";
import { duoNextStep, duoSummary, type DuoConfirmationScope, type ServedOnboardingPort } from "./onboarding-model.js";
import { useServedDuoSetup, useStillWaiting } from "./onboarding-duo-model.js";
import { methodFailed } from "./onboarding-profile-state.js";
import { BusyButton, CancelInterruptedSetup, ReloadSetup } from "./onboarding-steps.js";
import { useAttemptWait, useCloseReenrol, useConfirmation, useReopen } from "./onboarding-setup-model.js";
import { AppLockup } from "./app-lockup.js";
import type { ProfileOnboardingState } from "../../../models/profiles/public-profile.js";
import "./onboarding-setup.css";

const statusLabels = { idle: "Not started", pending: "Waiting for Duo", complete: "Added", unknown: "Not confirmed", unavailable: "Unavailable" } as const;

type Setup = ReturnType<typeof useServedDuoSetup>;
type Draft = ProfileOnboardingState | undefined;
type SetupBrowser = NonNullable<Draft>["browser"];

function isPreparing(browser: SetupBrowser | undefined): boolean {
  return browser?.state === "opening" || browser?.state === "reopening" || browser?.state === "checking";
}

function browserNoticeText(browser: SetupBrowser | undefined, stillPreparing: boolean): string | undefined {
  if (browser?.state === "failed") return operatorFailureSentence(browser.code);
  if (browser?.state === "closed") return "The setup browser was closed";
  if (!isPreparing(browser)) return undefined;
  return stillPreparing ? "Still preparing the setup browser…" : "Preparing the setup browser…";
}

function statusText(setup: Setup, statusReadFailed: boolean, stillWaiting: boolean): string | undefined {
  if (statusReadFailed) return;
  if (!setup.connected) return "Open setup from Relay";
  if (setup.pending === "portal") return "Opening Duo…";
  if (setup.pending) return "Waiting for Duo…";
  return stillWaiting ? "Still waiting for Duo" : undefined;
}

function MethodRow({ state, busy, actions }: { busy: boolean; state: keyof typeof statusLabels; actions: ReactNode }) {
  const complete = state === "complete";
  return <li>
    <button type="button" className="method-head" aria-pressed={!complete} disabled={busy || complete || state === "pending"}>
      <KeyRound className="icon" aria-hidden /><strong className="method-name">Security key</strong>
      <span className="method-status" data-state={state}>{complete && <Check className="icon" aria-hidden />}{statusLabels[state]}</span>
    </button>
    {!complete && actions}
  </li>;
}

type ActionsProps = Readonly<{
  duo: boolean; setup: Setup; reopen: ReturnType<typeof useReopen>; browserOpen: boolean; showReopen: boolean; addDisabled: boolean;
  onConfirm: (scope: DuoConfirmationScope, button: HTMLButtonElement) => void;
}>;

function MethodActions({ duo, setup, reopen, browserOpen, showReopen, addDisabled, onConfirm }: ActionsProps) {
  const add = async (button: HTMLButtonElement) => {
    if (duo) {
      const scope = await setup.start("key");
      if (scope) onConfirm(scope, button);
    }
    else if (setup.listening) setup.cancel(); else setup.open(true);
  };
  return <div className="method-actions">
    {showReopen && <Button variant="secondary" size="lg" disabled={reopen.reopening || setup.pending !== undefined} onClick={event => void reopen.reopen(event.currentTarget)}>{reopen.reopening ? "Reopening…" : "Reopen"}</Button>}
    <Button ref={reopen.openDuo} variant="secondary" size="lg" disabled={!setup.connected || !browserOpen || setup.pending !== undefined} onClick={() => setup.open(false)}>Open Duo</Button>
    <Button variant="primary" size="lg" disabled={addDisabled} onClick={event => void add(event.currentTarget)}>{setup.listening && !duo ? "Stop" : "Add this device"}</Button>
  </div>;
}

function focusRecovery(notice: HTMLSpanElement | null): void {
  notice?.focus();
}

function Notice({ failed, recovery, children }: { failed: boolean; recovery?: boolean | undefined; children: ReactNode }) {
  return <p role={failed ? "alert" : "status"} className="setup-notice" data-tone={failed ? "failure" : "info"}>
    {recovery ? <span ref={focusRecovery} tabIndex={-1}>{children}</span> : children}{recovery && <ReloadSetup />}</p>;
}

type Close = ReturnType<typeof useCloseReenrol>;

function finishLabel(first: boolean | undefined, switching: boolean) {
  if (first) return switching ? "Saving…" : "Use this key";
  return switching ? "Switching…" : "Use new key";
}

function ReenrolActions({ port, added, close, busy }: { busy: boolean; port: ServedOnboardingPort; added: boolean; close: Close }) {
  const reenrolSwitch = port.reenrolSwitch;
  const switching = close.closing === "complete" || reenrolSwitch?.switching === true;
  const closingSetup = busy || close.closing !== undefined || switching || reenrolSwitch?.held === true;
  const cancelling = close.closing === "cancel";
  return <div className="action-row">
    <BusyButton variant="secondary" disabled={closingSetup} busy={cancelling} onClick={() => void close.closeReenrol("cancel")}>{cancelling ? "Cancelling…" : "Cancel setup"}</BusyButton>
    <BusyButton variant={added ? "primary" : "secondary"} disabled={port.unavailable || !added || closingSetup || reenrolSwitch?.waiting} busy={switching}
      onClick={() => void close.closeReenrol("complete")}>{finishLabel(port.firstSetup, switching)}</BusyButton>
  </div>;
}

function SetupFooter({ port, added, setup, close }: { port: ServedOnboardingPort; added: boolean; setup: Setup; close: Close }) {
  return <footer className="setup-footer">
    {port.reenrol === true ? <ReenrolActions port={port} added={added} close={close} busy={setup.pending !== undefined} />
      : <div className="action-row"><Button variant="secondary" size="lg" onClick={() => window.close()}>Close</Button><Button variant={added ? "primary" : "secondary"} size="lg" onClick={() => setup.returnToParent()}>Back to Relay</Button></div>}
  </footer>;
}

function preparingKey(draft: Draft, browser: SetupBrowser | undefined): string | undefined {
  return isPreparing(browser) && browser !== undefined ? `${draft?.operationId}:${browser.state}:${browser.generation}` : undefined;
}

function reopenable(browser: SetupBrowser | undefined): boolean {
  return browser?.state === "failed" || browser?.state === "closed";
}

export function OnboardingSetup({ page, port }: { page: "fast" | "duo"; port: ServedOnboardingPort }) {
  return port.cancelOnly ? <CancelInterruptedSetup port={port} /> : <DuoCeremony page={page} port={port} />;
}

function focusSetupHeading(heading: HTMLHeadingElement | null): void {
  if (heading && document.activeElement === document.body) heading.focus();
}

function setupInstruction(port: ServedOnboardingPort, close: Close) {
  if (close.closing === "cancel") return "Cancelling setup…";
  if (close.closing || port.reenrolSwitch?.switching) return "Waiting for Relay…";
  const state = port.onboarding?.methods.key.state;
  if (state === "complete" && port.reenrol) return port.firstSetup ? "Select Use this key to finish" : "Select Use new key to finish";
  return state && duoNextStep[state];
}

function SetupLine({ port, close, problem, instruction }: {
  port: ServedOnboardingPort; close: Close; problem?: string | undefined; instruction?: string | undefined;
}) {
  const change = port.reenrolSwitch;
  const feedback = change?.feedback ?? close.closeFailure;
  if (change?.held) return <Notice failed recovery>{feedback}</Notice>;
  if (port.unavailable) return <Notice failed>Could not read the setup status, retrying</Notice>;
  if (feedback) return <Notice failed={!change?.waiting}>{feedback}</Notice>;
  return <Notice failed={!!problem || port.onboarding?.methods.key.state === "unknown"}>{problem ?? instruction ?? setupInstruction(port, close)}</Notice>;
}

function canAdd(setup: Setup, state: keyof typeof statusLabels, open: boolean) {
  return open && setup.connected && setup.pending === undefined && !methodFailed(state);
}

function DuoCeremony({ page, port }: { page: "fast" | "duo"; port: ServedOnboardingPort }) {
  const duo = page === "duo";
  const setup = useServedDuoSetup(port);
  const draft = port.onboarding;
  const methodStateNow = draft?.methods.key.state ?? "idle";
  const confirmation = useConfirmation(setup);
  const close = useCloseReenrol(port);
  const reopen = useReopen(port);
  const browser = draft?.browser;
  const stillPreparing = useStillWaiting(preparingKey(draft, browser));
  const browserNotice = browserNoticeText(browser, stillPreparing);
  const canReopen = reopenable(browser);
  const browserOpen = browser?.state === "open" && !reopen.reopening;
  const statusReadFailed = port.unavailable === true;
  const added = setup.methods.key;
  const stillWaiting = useAttemptWait(setup, draft);
  const status = statusText(setup, statusReadFailed, stillWaiting);
  const addDisabled = !canAdd(setup, methodStateNow, browserOpen);
  const problem = reopen.reopenFailure ?? setup.failure ?? (canReopen ? browserNotice : undefined);
  return <div className="hub-duo-setup" ref={reopen.attachCeremony}>
    <a tabIndex={0} href="#setup-main" className="skip-link">Skip to setup</a>
    <header className="setup-brand"><AppLockup /><span>Duo setup</span></header>
    <main id="setup-main" ref={reopen.restoreFocus}><header className="heading" ref={port.mountSetup}>
      <h1 tabIndex={-1} ref={port.firstSetup ? focusSetupHeading : undefined}>
        {port.reenrol && !port.firstSetup ? "Set up Duo again" : "Set up Duo"}
      </h1>
      <SetupLine port={port} close={close} problem={problem} instruction={status ?? browserNotice} />
    </header>
      <ul className="method-list"><MethodRow state={methodStateNow} busy={setup.pending !== undefined}
        actions={<MethodActions duo={duo} setup={setup} reopen={reopen} browserOpen={browserOpen}
          showReopen={canReopen && !statusReadFailed} addDisabled={addDisabled} onConfirm={confirmation.show} />} /></ul>
    </main>
    <SetupFooter port={port} added={added} setup={setup} close={close} />
    <span className="sr-only" role="status">{duoSummary(setup.methods, draft)}</span>
    <Dialog open={confirmation.confirming} onOpenChange={open => { if (!open) confirmation.dismiss(); }}>
      <DialogContent size="sm" onCloseAutoFocus={confirmation.restore} title="Add security key?" description="Confirm once Duo shows the device as added.">
        <DialogFooter><Button variant="secondary" onClick={confirmation.dismiss}>Cancel</Button>
          <Button variant="primary" disabled={!confirmation.enabled} onClick={confirmation.confirm}>Device added</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  </div>;
}
