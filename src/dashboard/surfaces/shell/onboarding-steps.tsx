import type { ChangeEvent, ComponentProps, ReactNode, RefObject } from "react";
import { Check, CircleDashed, CircleHelp, KeyRound, LoaderCircle, PanelTop, PanelTopClose, TriangleAlert, X, type LucideIcon } from "lucide-react";
import { operatorFailureSentence } from "../../../models/failures/error-catalog.js";
import { Button, Dialog, DialogContent, DialogFooter, Field, Input, SecretField } from "../../ds/ui.js";
import { AppLockup } from "./app-lockup.js";
import { duoMethodLabels, duoSummary, type OnboardingDetails, type ServedOnboardingPort } from "./onboarding-model.js";
import { sameDraft } from "./onboarding-profile-state.js";
import type { credentialActions, PageScope } from "./onboarding-actions.js";
import type { Cancellation, CredentialForm, DuoWindow, FormStep } from "./onboarding-page-model.js";

const BRAND = <div className="brand"><AppLockup /></div>;
const SPINNER = <LoaderCircle aria-hidden className="icon animate-spin motion-reduce:animate-none" />;

export function BusyButton({ busy, children, ...button }: ComponentProps<typeof Button> & { busy: boolean }) {
  return <Button variant="primary" size="lg" type="button" aria-busy={busy || undefined} {...button}>{busy && SPINNER}{children}</Button>;
}

function FormError({ children, recovery }: { children: ReactNode; recovery?: RefObject<HTMLParagraphElement | null> | undefined }) {
  return <p ref={recovery} tabIndex={recovery ? -1 : undefined} className="form-error" role="alert">{children}</p>;
}

export function InaccessibleOnboarding({ onStart }: { onStart: () => void }) {
  return <div className="hub-onboarding">{BRAND}<main><div className="stack">
    <h1>Start with your details</h1>
    <p>Complete the previous setup steps to continue.</p>
    <Button variant="primary" size="lg" className="self-start" onClick={onStart}>Start with your details</Button>
  </div></main></div>;
}

export function OnboardingFrame({ children }: { children: ReactNode }) {
  return <div className="hub-onboarding"><a tabIndex={0} href="#onboarding-main" className="skip">Skip to content</a>{BRAND}<main id="onboarding-main" tabIndex={-1}>{children}</main></div>;
}

export function RefusedOnboarding({ refusal }: { refusal: NonNullable<ServedOnboardingPort["refusal"]> }) {
  return <OnboardingFrame><div className="stack"><FormError>{operatorFailureSentence(refusal)}</FormError></div></OnboardingFrame>;
}

function DuoMethodPill({ state }: { state: keyof typeof duoMethodLabels }) {
  const Icon = state === "idle" ? CircleDashed : state === "pending" ? LoaderCircle : state === "complete" ? Check : X;
  return <span className="duo-method-pill" data-state={state}><Icon aria-hidden />{duoMethodLabels[state]}</span>;
}

const FIELDS: Readonly<Record<keyof OnboardingDetails, readonly [label: string, type: string, autoComplete: string]>> = {
  firstName: ["First name", "text", "given-name"], lastName: ["Last name", "text", "family-name"],
  ucpathUsername: ["UCPath username", "text", "off"], ucpathPassword: ["UCPath password", "password", "off"],
};
type CredentialProps = Readonly<{ form: CredentialForm; actions: ReturnType<typeof credentialActions>; submitting: boolean }>;

function CredentialField({ name, form, actions, submitting }: CredentialProps & { name: keyof OnboardingDetails }) {
  const [label, type, autoComplete] = FIELDS[name];
  const shared = {
    name, autoComplete, maxLength: name === "firstName" || name === "lastName" ? 64 : 160, required: true, disabled: submitting, value: form.details[name] ?? "", size: "lg" as const,
    onChange: (event: ChangeEvent<HTMLInputElement>) => actions.change(name, event.target.value),
    onBlur: () => actions.leave(name),
  };
  return <Field label={label} error={form.errors[name]}>
    {type === "password" ? <SecretField {...shared} label={label} />
      : <Input {...shared} type={type} spellCheck={false} />}
  </Field>;
}

type CredentialsStepProps = Omit<CredentialProps, "submitting"> & {
  page: PageScope; problem: string | undefined; formRef: RefObject<HTMLFormElement | null>;
};

export function CredentialsStep({ page, problem, formRef, ...shared }: CredentialsStepProps) {
  const { actions } = shared;
  const { submitting } = page.submission;
  const field = (name: keyof OnboardingDetails) => <CredentialField name={name} {...shared} submitting={submitting} />;
  return <form ref={formRef} className="auth-form" noValidate onSubmit={event => void actions.submit(event)}>
    <div className="name-row">{field("firstName")}{field("lastName")}</div>
    {field("ucpathUsername")}{field("ucpathPassword")}
    {problem && <FormError>{problem}</FormError>}
    <FormError>{page.messages.formError}</FormError>
    <BusyButton className="self-start" type="submit" busy={submitting} disabled={submitting || page.port.unavailable}>
      {submitting ? "Setting up…" : "Continue"}
    </BusyButton>
  </form>;
}

function openWindowTitle({ waiting, stillWaiting }: DuoWindow): string {
  if (!waiting) return "Setup window is open";
  return `${stillWaiting ? "Still waiting" : "Waiting"} for Duo to add Security key`;
}

function windowState(duo: DuoWindow, setup: NonNullable<DuoWindow["setupWindow"]>, keyAdded: boolean): readonly [icon: LucideIcon, title: string, description?: string] {
  const { state } = setup;
  if (state === "failed") return [duo.opening ? LoaderCircle : TriangleAlert, `Could not ${setup.code === "DUO_SETUP_OPEN_FAILED" ? "open" : "reopen"} setup window`, operatorFailureSentence(setup.code)];
  if (duo.opening) {
    const reopening = state === "reopening", doing = reopening ? "Reopening" : "Opening";
    return [LoaderCircle, `${duo.stillOpening ? "Still opening" : doing} setup window…`, reopening ? "Closing the previous window first." : undefined];
  }
  if (state === "open") return [PanelTop, openWindowTitle(duo)];
  if (state === "closed") return [PanelTopClose, "Setup window closed", keyAdded ? "Your security key is confirmed. Reopen or finish." : "Reopen to continue."];
  return [CircleHelp, "Checking setup window…", "Relay cannot read the window. Reopen to check."];
}

function DuoWindowState({ duo, setup, keyAdded }: { duo: DuoWindow; setup: NonNullable<DuoWindow["setupWindow"]>; keyAdded: boolean }) {
  const [Icon, title, description] = windowState(duo, setup, keyAdded);
  return <div className="window-state" role={setup.state === "failed" ? "alert" : "status"}><Icon className="icon" aria-hidden /><div><strong>{title}</strong>{description && <p>{description}</p>}</div></div>;
}

type DuoStepProps = Readonly<{ duo: DuoWindow; page: PageScope; keyAdded: boolean; cancellation: Cancellation; onFinish: () => void }>;

function recoveryProved({ onboarding, unavailable, readRevision = 0 }: ServedOnboardingPort, { unknown: { current } }: Cancellation): boolean {
  return !unavailable && current !== undefined && sameDraft(onboarding, current) && readRevision > current.readRevision;
}

function DuoPrimaryButton({ duo, page: { port, submission }, keyAdded, cancellation, onFinish }: DuoStepProps) {
  const { opening, setupWindow } = duo;
  const { submitting, completionUnknown } = submission;
  const reopen = setupWindow !== undefined && setupWindow.state !== "open";
  const recoveryBlocked = completionUnknown && !recoveryProved(port, cancellation);
  const locked = submitting || opening, finishing = keyAdded && submitting && !cancellation.inFlight.current;
  const label = () => {
    if (keyAdded) return finishing ? "Finishing…" : "Finish setup";
    if (opening) return setupWindow?.state === "reopening" ? "Reopening…" : "Opening…";
    return reopen ? "Reopen" : "Show window";
  };
  const open = () => void duo.browser.open(reopen);
  return <>{keyAdded && reopen && <Button variant="secondary" size="lg" disabled={locked || recoveryBlocked} onClick={open}>Reopen</Button>}
    <BusyButton busy={opening || finishing} disabled={locked || (keyAdded ? completionUnknown || port.unavailable : recoveryBlocked)} onClick={keyAdded ? onFinish : open}>{label()}</BusyButton></>;
}

export function DuoStep(props: DuoStepProps) {
  const { duo, page: { port, messages: { error }, submission }, keyAdded, cancellation } = props;
  const { setupWindow } = duo, draft = port.onboarding;
  const cancelling = cancellation.inFlight.current;
  return <>
    <ul className="method-list" aria-label="Duo methods"><li><span className="method-name"><KeyRound className="icon" aria-hidden />Security key</span><DuoMethodPill state={draft?.methods.key.state ?? "idle"} /></li></ul>
    <p className="sr-only" role="status">{duoSummary({ key: keyAdded }, draft)}</p>
    {error && (submission.completionUnknown || setupWindow?.state !== "failed" && !port.unavailable) &&
      <FormError recovery={submission.completionUnknown ? cancellation.recovery : undefined}>{error}</FormError>}
    {setupWindow && <DuoWindowState duo={duo} setup={setupWindow} keyAdded={keyAdded} />}
    <footer className="actions">
      <BusyButton variant="ghost" busy={cancelling} disabled={submission.submitting || submission.completionUnknown || !draft || port.unavailable}
        onClick={event => cancellation.request("setup", event.currentTarget)}>{cancelling ? "Cancelling…" : "Cancel setup"}</BusyButton>
      <DuoPrimaryButton {...props} />
    </footer>
  </>;
}

export function ReadyStep({ page: { port, messages: { error }, submission: { submitting, completionUnknown } }, cancellation, onFinish }: DuoStepProps) {
  const finishing = submitting && !cancellation.inFlight.current;
  return <>
    {error && <FormError recovery={completionUnknown ? cancellation.recovery : undefined}>{error}</FormError>}
    <ul className="ready-list">{["Your details saved", "Security key confirmed"].map(text => <li key={text}><Check className="icon" />{text}</li>)}</ul>
    <BusyButton className="self-start" busy={finishing} disabled={submitting || completionUnknown || port.unavailable} onClick={onFinish}>
      {finishing ? "Opening dashboard…" : "Go to dashboard"}
    </BusyButton>
  </>;
}

type CancelSignupProps = Readonly<{ cancellation: Cancellation; heading: RefObject<HTMLElement | null>; onConfirm: (next: FormStep) => void }>;

export function CancelSignupDialog({ cancellation: { open, trigger, recovery, target, dismiss }, heading, onConfirm }: CancelSignupProps) {
  const confirm = () => {
    if (!open || !target) return;
    dismiss();
    onConfirm(target.next);
  };
  return <Dialog open={open} onOpenChange={next => { if (!next) dismiss(); }}>
    <DialogContent size="sm" title="Cancel setup?"
      description="Your unfinished profile and entered credentials are removed from this computer. Devices already added stay in Duo." onCloseAutoFocus={event => {
        event.preventDefault();
        (recovery.current ?? (trigger.current?.isConnected && !trigger.current.hasAttribute("disabled") ? trigger.current : heading.current))?.focus();
      }}>
      <DialogFooter>
        <Button variant="secondary" autoFocus onClick={dismiss}>Keep setting up</Button>
        <Button variant="danger" onClick={confirm}>Cancel setup</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
