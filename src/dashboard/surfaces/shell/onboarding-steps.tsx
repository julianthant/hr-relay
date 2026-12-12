import type { ChangeEvent, FormEvent, RefObject } from "react";
import { Check, CircleDashed, CircleHelp, KeyRound, LoaderCircle, PanelTop, PanelTopClose, TriangleAlert, X } from "lucide-react";
import type { ProfileOnboardingBrowser } from "../../../models/profiles/public-profile.js";
import { operatorFailureSentence } from "../../../models/failures/error-catalog.js";
import { Button, Dialog, DialogContent, DialogFooter, Field, Input, SecretField } from "../../ds/ui.js";
import { AppLockup } from "./app-lockup.js";
import { duoMethodLabels, type OnboardingDetails, type OnboardingErrors, type ServedOnboardingPort } from "./onboarding-model.js";

export type SetupWindow = ProfileOnboardingBrowser | { state: "checking"; generation: number };
type KeyState = keyof typeof duoMethodLabels;

export function InaccessibleOnboarding({ onStart }: { onStart: () => void }) {
  return <div className="hub-onboarding"><div className="brand"><AppLockup /></div><main><div className="stack"><h1>Start with your details</h1><p>Complete the previous setup steps to continue.</p><Button variant="primary" size="lg" className="self-start" onClick={onStart}>Start with your details</Button></div></main></div>;
}

export function RefusedOnboarding({ refusal }: { refusal: NonNullable<ServedOnboardingPort["refusal"]> }) {
  return <div className="hub-onboarding"><a tabIndex={0} href="#onboarding-main" className="skip">Skip to content</a><div className="brand"><AppLockup /></div><main id="onboarding-main" tabIndex={-1}><div className="stack"><p className="form-error" role="alert">{operatorFailureSentence(refusal)}</p></div></main></div>;
}

function DuoMethodPill({ state }: { state: KeyState }) {
  const Icon = state === "idle" ? CircleDashed : state === "pending" ? LoaderCircle : state === "complete" ? Check : X;
  return <span className="duo-method-pill" data-state={state}><Icon aria-hidden />{duoMethodLabels[state]}</span>;
}

type CredentialFieldContext = Readonly<{ details: OnboardingDetails; errors: OnboardingErrors; submitting: boolean; signup: boolean;
  onValue: (name: keyof OnboardingDetails, value: string) => void; onLeave: (name: keyof OnboardingDetails) => void }>;

function CredentialField({ name, label, type, autoComplete, form }: { name: keyof OnboardingDetails; label: string; type: string; autoComplete: string; form: CredentialFieldContext }) {
  const shared = {
    name, autoComplete, maxLength: 160, required: true, disabled: form.submitting, value: form.details[name] ?? "", size: "lg" as const,
    onChange: (event: ChangeEvent<HTMLInputElement>) => form.onValue(name, event.target.value),
    onBlur: () => form.onLeave(name),
  };
  return <Field label={label} error={form.errors[name]} description={form.signup && name === "password" ? "Use at least 8 characters" : undefined}>
    {name === "password" || name === "ucpathPassword" ? <SecretField {...shared} label={label} />
      : <Input {...shared} type={type} spellCheck={type === "email" ? false : undefined} inputMode={type === "email" ? "email" : undefined} />}
  </Field>;
}

function SubmitButton({ form, ucpath, unavailable }: { form: CredentialFieldContext; ucpath: boolean; unavailable: boolean | undefined }) {
  const { signup, submitting } = form;
  return <Button variant="primary" size="lg" className={signup && ucpath ? undefined : "self-start"} type="submit" aria-busy={submitting || undefined} disabled={submitting || unavailable}>{submitting && <LoaderCircle aria-hidden className="icon animate-spin motion-reduce:animate-none" />}{submitting ? signup ? "Creating profile…" : "Logging in…" : signup ? ucpath ? "Create profile" : "Continue" : "Log in"}</Button>;
}

type CredentialsView = Readonly<{ ucpath: boolean; unavailable: boolean | undefined; problem: string | undefined; formError: string | undefined }>;

export function CredentialsStep({ form, formRef, view, onSubmit, onBack, onSwitch }: { form: CredentialFieldContext; formRef: RefObject<HTMLFormElement | null>; view: CredentialsView;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void; onBack: () => void; onSwitch: () => Promise<void> }) {
  const { signup, submitting } = form;
  const ucpathStep = signup && view.ucpath;
  const submit = <SubmitButton form={form} ucpath={view.ucpath} unavailable={view.unavailable} />;
  return <><form ref={formRef} className="auth-form" noValidate onSubmit={onSubmit}>
    {signup && !view.ucpath && <div className="name-row"><CredentialField name="firstName" label="First name" type="text" autoComplete="given-name" form={form} /><CredentialField name="lastName" label="Last name" type="text" autoComplete="family-name" form={form} /></div>}
    {!ucpathStep && <><CredentialField name="email" label="Work email" type="email" autoComplete="username" form={form} /><CredentialField name="password" label="Password" type="password" autoComplete={signup ? "new-password" : "current-password"} form={form} /></>}
    {ucpathStep && <><CredentialField name="ucpathUsername" label="UCPath username" type="text" autoComplete="off" form={form} /><CredentialField name="ucpathPassword" label="UCPath password" type="password" autoComplete="off" form={form} /></>}
    {view.problem && <p className="form-error" role="alert">{view.problem}</p>}<p className="form-error" role="alert">{view.formError}</p>{ucpathStep ? <footer className="actions"><Button variant="ghost" size="lg" type="button" disabled={submitting} onClick={onBack}>Back</Button>{submit}</footer> : submit}
  </form><div className="switch-row"><span>{signup ? "Already have a profile?" : "New to Relay?"}</span><a tabIndex={0} className="text-link" aria-disabled={submitting || undefined} href={`?onboarding=${signup ? "login" : "signup"}`} onClick={async event => { event.preventDefault(); await onSwitch(); }}>{signup ? "Log in" : "Sign up"}</a></div></>;
}

type DuoWindowView = Readonly<{ setupWindow: SetupWindow | undefined; opening: boolean; openingStage: "waiting" | "still"; waitTitle: string | undefined; keyAdded: boolean }>;

function windowTitle({ setupWindow, opening, openingStage, waitTitle }: DuoWindowView): string {
  if (setupWindow?.state === "failed") return setupWindow.code === "DUO_SETUP_OPEN_FAILED" ? "Could not open setup window" : "Could not reopen setup window";
  if (opening) return openingStage === "still" ? "Still opening setup window…" : setupWindow?.state === "reopening" ? "Reopening setup window…" : "Opening setup window…";
  if (setupWindow?.state === "open") return waitTitle ?? "Setup window is open";
  return setupWindow?.state === "closed" ? "Setup window closed" : "Checking setup window…";
}

function windowDescription({ setupWindow, opening, keyAdded }: DuoWindowView): string | undefined {
  if (setupWindow?.state === "failed") return operatorFailureSentence(setupWindow.code);
  if (opening) return setupWindow?.state === "reopening" ? "Closing the previous window first." : undefined;
  if (setupWindow?.state === "open") return undefined;
  if (setupWindow?.state === "closed") return keyAdded ? "Your security key is confirmed. Reopen or finish." : "Reopen to continue.";
  return "Relay cannot read the window. Reopen to check.";
}

function windowIcon({ setupWindow, opening }: DuoWindowView) {
  if (opening) return LoaderCircle;
  return setupWindow?.state === "failed" ? TriangleAlert : setupWindow?.state === "closed" ? PanelTopClose : setupWindow?.state === "open" ? PanelTop : CircleHelp;
}

function DuoWindowState({ view, setup }: { view: DuoWindowView; setup: SetupWindow }) {
  const WindowIcon = windowIcon(view);
  const description = windowDescription(view);
  return <div className="window-state" role={setup.state === "failed" ? "alert" : "status"}><WindowIcon className="icon" aria-hidden /><div><strong>{windowTitle(view)}</strong>{description && <p>{description}</p>}</div></div>;
}

type DuoStepState = Readonly<{ keyState: KeyState | undefined; summary: string; error: string | undefined; unavailable: boolean | undefined; draftMissing: boolean;
  submitting: boolean; completionUnknown: boolean; cancelling: boolean; recoveryBlocked: boolean; finishing: boolean; reopen: boolean }>;
type DuoStepActions = Readonly<{ onCancel: (trigger: HTMLElement) => void; onOpen: (reopen: boolean) => void; onFinish: () => void }>;

function primaryLabel({ opening, keyAdded, setupWindow }: DuoWindowView, { finishing, reopen }: DuoStepState): string {
  if (keyAdded) return finishing ? "Finishing…" : "Finish setup";
  if (opening) return setupWindow?.state === "reopening" ? "Reopening…" : "Opening…";
  return reopen ? "Reopen" : "Show window";
}

function footerFlags({ opening, keyAdded }: DuoWindowView, state: DuoStepState) {
  const { submitting, completionUnknown, recoveryBlocked, finishing, unavailable } = state;
  return {
    busy: opening || keyAdded && finishing,
    cancelDisabled: submitting || completionUnknown || state.draftMissing || unavailable,
    reopenDisabled: opening || submitting || recoveryBlocked,
    primaryDisabled: submitting || (keyAdded ? completionUnknown : recoveryBlocked) || opening || keyAdded && unavailable,
  };
}

function DuoFooter({ view, state, actions }: { view: DuoWindowView; state: DuoStepState; actions: DuoStepActions }) {
  const { keyAdded } = view;
  const { cancelling, reopen } = state;
  const { busy, cancelDisabled, reopenDisabled, primaryDisabled } = footerFlags(view, state);
  return <footer className="actions"><Button variant="ghost" size="lg" disabled={cancelDisabled} aria-busy={cancelling || undefined} onClick={event => actions.onCancel(event.currentTarget)}>{cancelling && <LoaderCircle aria-hidden className="icon animate-spin motion-reduce:animate-none" />}{cancelling ? "Cancelling…" : "Cancel sign-up"}</Button>
    {keyAdded && reopen && <Button variant="secondary" size="lg" disabled={reopenDisabled} onClick={() => actions.onOpen(true)}>Reopen</Button>}
    <Button variant="primary" size="lg" type="button" aria-busy={busy || undefined} disabled={primaryDisabled} onClick={() => keyAdded ? actions.onFinish() : actions.onOpen(reopen)}>{busy && <LoaderCircle aria-hidden className="icon animate-spin motion-reduce:animate-none" />}{primaryLabel(view, state)}</Button></footer>;
}

export function DuoStep({ view, state, actions }: { view: DuoWindowView; state: DuoStepState; actions: DuoStepActions }) {
  const { setupWindow } = view;
  return <>
    <ul className="method-list" aria-label="Duo methods"><li><span className="method-name"><KeyRound className="icon" aria-hidden />Security key</span><DuoMethodPill state={state.keyState ?? (view.keyAdded ? "complete" : "idle")} /></li></ul>
    <p className="sr-only" role="status">{state.summary}</p>{state.error && setupWindow?.state !== "failed" && !state.unavailable && <p className="form-error" role="alert">{state.error}</p>}{setupWindow && <DuoWindowState view={view} setup={setupWindow} />}<DuoFooter view={view} state={state} actions={actions} />
  </>;
}

export function ReadyStep({ error, finishing, disabled, onFinish }: { error: string | undefined; finishing: boolean; disabled: boolean; onFinish: () => void }) {
  return <>{error && <p className="form-error" role="alert">{error}</p>}<ul className="ready-list">{["Your details saved", "Security key confirmed"].map(text => <li key={text}><Check className="icon" />{text}</li>)}</ul><Button variant="primary" size="lg" className="self-start" type="button" aria-busy={finishing || undefined} disabled={disabled} onClick={onFinish}>{finishing && <LoaderCircle aria-hidden className="icon animate-spin motion-reduce:animate-none" />}{finishing ? "Opening dashboard…" : "Go to dashboard"}</Button></>;
}

export function CancelSignupDialog({ open, onDismiss, onConfirm, restoreFocus }: { open: boolean; onDismiss: () => void; onConfirm: () => void; restoreFocus: () => void }) {
  return <Dialog open={open} onOpenChange={next => { if (!next) onDismiss(); }}><DialogContent size="sm" title="Cancel sign-up?" description="Your unfinished profile and entered credentials are removed from this computer. Devices already added stay in Duo." onCloseAutoFocus={event => {
    event.preventDefault();
    restoreFocus();
  }}><DialogFooter><Button variant="secondary" autoFocus onClick={() => onDismiss()}>Keep setting up</Button><Button variant="danger" onClick={onConfirm}>Cancel sign-up</Button></DialogFooter></DialogContent></Dialog>;
}
