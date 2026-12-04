import { ProfileOnboardingBrowserFailureCodeSchema, PROFILE_ONBOARDING_STATE, PROFILE_WAIT_CODES, profilePendingStep } from "../../../models/profiles/public-profile.js";
import type { DashboardClient } from "../../client/index.js";
import { DashboardClientError } from "../../client/errors.js";
import type { ConfirmProfileOnboardingDuoRequest, DuoReenrolState, ProfileBusyCounts, ProfileOnboardingState, ProfileOnboardingMethod, PublicProfileState } from "../../../models/profiles/public-profile.js";
import { operatorFailureSentence } from "../../../models/failures/error-catalog.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export type OnboardingStep = "login" | "signup" | "duo" | "ready";
export type OnboardingDetails = { firstName: string; lastName: string; email: string; password: string; ucpathUsername?: string; ucpathPassword?: string };
export type OnboardingErrors = Partial<Record<keyof OnboardingDetails, string>>;
export type DuoMethods = { key: boolean };
export type DuoConfirmationScope = Readonly<Pick<ConfirmProfileOnboardingDuoRequest, "operationId" | "method" | "attemptId"> & {
  profileId: ProfileOnboardingState["profileId"]; generation: number; authorityScope: object | undefined;
}>;

export interface ServedOnboardingPort {
  readonly onboarding?: ProfileOnboardingState;
  readonly unavailable?: boolean;
  /** Set when the draft is a re-enrolment of the signed-in profile: `complete` switches to the new key and `cancel` keeps the old ones. */
  readonly reenrol?: true;
  readonly reenrolSwitch?: { readonly waiting: boolean; readonly switching: boolean; readonly feedback?: string | undefined };
  readonly authorityScope?: object;
  readonly readRevision?: number;
  /** Set only for the first profile read, so a later sign-in refusal stays on the form. */
  readonly refusal?: Extract<PublicProfileState, { state: "refused" }>["code"];
  complete(): Promise<PublicProfileState>;
  cancel(): Promise<PublicProfileState>;
  cancelDuo(method: ProfileOnboardingMethod, attemptId: string): Promise<PublicProfileState>;
  showBrowser(): Promise<PublicProfileState>;
  reopenBrowser(): Promise<PublicProfileState>;
  openPortal(): Promise<PublicProfileState>;
  start(method: ProfileOnboardingMethod): Promise<PublicProfileState>;
  confirmDuo(scope: DuoConfirmationScope): Promise<PublicProfileState>;
  resume(): Promise<PublicProfileState>;
  validate(this: void, step: "login" | "signup", details: OnboardingDetails): OnboardingErrors;
  submit(step: "login" | "signup", details: OnboardingDetails): Promise<PublicProfileState>;
}

export function validateOnboarding(step: "login" | "signup", details: OnboardingDetails): OnboardingErrors {
    const errors: OnboardingErrors = {};
    if (step === "signup") {
      if (!details.firstName.trim()) errors.firstName = "Enter your first name.";
      if (!details.lastName.trim()) errors.lastName = "Enter your last name.";
      if (!details.ucpathUsername?.trim()) errors.ucpathUsername = "Enter your UCPath username.";
      if (!details.ucpathPassword) errors.ucpathPassword = "Enter your UCPath password.";
    }
    if (!details.email.trim()) errors.email = "Enter your work email.";
    else if (!/^[^\s@]+@ucsd\.edu$/iu.test(details.email.trim())) errors.email = "Use your @ucsd.edu email.";
    if (!details.password) errors.password = "Enter a password.";
    else if (step === "signup" && details.password.length < 8) errors.password = "Use at least 8 characters.";
    return errors;
}

export function createServedOnboardingPort(client: DashboardClient, settled: (state: PublicProfileState) => void, onboarding?: ProfileOnboardingState): ServedOnboardingPort {
  const accept = (result: PublicProfileState, allowActive = false) => {
    if (result.state === "active" && !allowActive) throw new Error("ONBOARDING_DRAFT_REQUIRED");
    if (onboarding && (result.state === PROFILE_ONBOARDING_STATE && (result.operationId !== onboarding.operationId || result.profileId !== onboarding.profileId)
      || result.state === "active" && (result.profileId !== onboarding.profileId || result.duoState !== "ready"))) throw new Error("ONBOARDING_SCOPE_REPLACED");
    settled(result); return result;
  };
  return Object.freeze<ServedOnboardingPort>({ validate: validateOnboarding, onboarding,
    async complete() { if (!onboarding) throw new Error("ONBOARDING_DRAFT_REQUIRED"); const result = await client.completeProfileOnboarding({ operationId: onboarding.operationId }); return accept(result, true); },
    async cancel() { if (!onboarding) throw new Error("ONBOARDING_DRAFT_REQUIRED"); const result = await client.cancelProfileOnboarding({ operationId: onboarding.operationId }); return accept(result); },
    async cancelDuo(method, attemptId) { if (!onboarding) throw new Error("ONBOARDING_DRAFT_REQUIRED"); return accept(await client.cancelProfileOnboardingDuo({ operationId: onboarding.operationId, method, attemptId })); },
    async showBrowser() { if (!onboarding) throw new Error("ONBOARDING_DRAFT_REQUIRED"); return accept(await client.showProfileOnboardingBrowser({ operationId: onboarding.operationId })); },
    async reopenBrowser() { if (!onboarding) throw new Error("ONBOARDING_DRAFT_REQUIRED"); return accept(await client.reopenProfileOnboardingBrowser({ operationId: onboarding.operationId, generation: onboarding.browser.generation })); },
    async openPortal() { if (!onboarding) throw new Error("ONBOARDING_DRAFT_REQUIRED"); return accept(await client.openProfileOnboardingPortal({ operationId: onboarding.operationId })); },
    async start(method) { if (!onboarding) throw new Error("ONBOARDING_DRAFT_REQUIRED"); const result = await client.startProfileOnboardingDuo({ operationId: onboarding.operationId, method }); return accept(result); },
    async confirmDuo(scope) {
      if (!onboarding || scope.operationId !== onboarding.operationId || scope.profileId !== onboarding.profileId) throw new Error("ONBOARDING_SCOPE_REPLACED");
      const result = await client.confirmProfileOnboardingDuo({ operationId: scope.operationId, method: scope.method, attemptId: scope.attemptId, operatorConfirmed: true });
      return accept(result);
    },
    async resume() { return accept(await client.resumeProfile(), true); },
    async submit(step, details) {
      const result = step === "signup" ? await client.signUpProfile({ ...details, ucpathUsername: details.ucpathUsername ?? "", ucpathPassword: details.ucpathPassword ?? "" }) : await client.signInProfile({ email: details.email, password: details.password });
      if (step === "signup" && result.state !== PROFILE_ONBOARDING_STATE && result.state !== "refused" && result.state !== "error") throw new Error("ONBOARDING_DRAFT_REQUIRED");
      return accept(result, step === "login");
    },
  });
}

export const duoMethodLabels = Object.freeze({ idle: "Not started", pending: "Pending", complete: "Completed", unknown: "Not confirmed", unavailable: "Unavailable" });
export function duoMethodPresentation(state: keyof typeof duoMethodLabels) {
  const failed = state === "unknown" || state === "unavailable";
  return {
    note: state === "complete" ? "This sign-in method is verified. No further enrollment is needed."
      : state === "unknown" ? "Relay could not confirm this attempt. In Duo, open Manage devices and remove any device you do not recognize, then start over."
      : failed ? "Relay cannot set up this method from here. Return to Relay to check setup."
      : state === "pending" ? "Waiting for Duo security key enrollment."
      : "Fast Duo creates the software key only when Duo requests it.",
    track: [
      { label: "Started", tone: state === "idle" ? "off" : "complete" },
      { label: failed ? "Not confirmed" : "Added in Duo", tone: failed ? "failed" : state === "idle" ? "off" : state },
      { label: "Confirmed by Relay", tone: state === "complete" ? "complete" : "off" },
    ],
  };
}

export function duoSummary(methods: DuoMethods, draft?: ProfileOnboardingState): string {
  if (draft) return `Security key: ${duoMethodLabels[draft.methods.key.state]}`;
  return methods.key ? "Security key ready" : "Security key not added";
}

const SIGN_IN_SENTENCES: Readonly<Record<string, string>> = Object.freeze({
  PROFILE_SIGN_IN_REFUSED: "Wrong email or password",
  COMMAND_OUTCOME_UNCERTAIN: "No reply from Relay. Reload the page to check.",
});
/** Plain lines for sign-in and Duo setup; every other code keeps its catalog sentence. */
export const signInSentence = (code: string): string => SIGN_IN_SENTENCES[code] ?? operatorFailureSentence(code);

const BUSY_LABELS = [["runs", "run"], ["writes", "write"], ["duo", "Duo lease"], ["artifacts", "artifact"], ["children", "worker"], ["commands", "command"]] as const;
function withBusyCounts(sentence: string, counts: ProfileBusyCounts | undefined): string {
  if (counts === undefined) return sentence;
  const work = BUSY_LABELS.filter(([kind]) => counts[kind] > 0)
    .map(([kind, label]) => `${counts[kind]} ${label}${counts[kind] === 1 ? "" : "s"}`);
  return `${sentence} Busy with ${work.join(", ")}.`;
}

export function profileFailureSentence(state: Extract<PublicProfileState, { state: "refused" | "error" }>): string {
  return withBusyCounts(signInSentence(state.code), state.busyCounts);
}

/** The session read refuses as stale while a log out is still moving; that says nothing about how the log out ends. */
const staleRead = (value: PublicProfileState): boolean => value.state === "refused" && value.code === "PROFILE_SESSION_STALE";
const reenrolWait = (operation: "duo-switch" | "duo-cancel", counts: ProfileBusyCounts | undefined): string =>
  withBusyCounts(operation === "duo-switch" ? "Relay will switch to the new key when this profile is idle." : "Relay will cancel setup when this profile is idle.", counts);
const waitError = (error: unknown): boolean => error instanceof Error && "code" in error && typeof error.code === "string" && PROFILE_WAIT_CODES.has(error.code);
/** Log out is still settling: sign-in waits for the session to change. */
const awaitingLogout = (state: PublicProfileState | undefined): boolean => state?.state === "cancelling" || state?.state === "refused" && state.code === "PROFILE_LOGOUT_BLOCKED";
/** The last browser was not proved closed: sign-in stays blocked until a session read settles it. */
const closureUncertain = (state: PublicProfileState | undefined): boolean => (state?.state === "refused" || state?.state === "error") && state.code === "BROWSER_CLOSURE_UNPROVED";

/**
 * Splits what the session says into `problem`, which still applies until the session changes (authority, log out, browser closure),
 * and `signInProblem`, the answer to the last sign-in, which the form clears on typing, resubmit and switching between Log in and Sign up.
 */
export function signInProblems(state: PublicProfileState | undefined, authorityUnavailable: boolean,
  signInRefusal?: Extract<PublicProfileState, { state: "refused" }>): { problem: string | undefined; signInProblem: string | undefined } {
  if (authorityUnavailable) return { problem: operatorFailureSentence("PROFILE_AUTHORITY_UNAVAILABLE"), signInProblem: undefined };
  if (state?.state === "cancelling" || state?.state === "refused" && state.code === "PROFILE_LOGOUT_BLOCKED") {
    return { problem: withBusyCounts(operatorFailureSentence("PROFILE_LOGOUT_BLOCKED"), state.busyCounts),
      signInProblem: signInRefusal === undefined ? undefined : profileFailureSentence(signInRefusal) };
  }
  if ((state?.state === "refused" || state?.state === "error") && closureUncertain(state)) return { problem: signInSentence(state.code), signInProblem: undefined };
  if (state?.state === "signed-out" && state.logoutIncomplete) return { problem: operatorFailureSentence("PROFILE_LOGOUT_INCOMPLETE"), signInProblem: undefined };
  if (state?.state === "refused" || state?.state === "error") return { problem: undefined, signInProblem: profileFailureSentence(state) };
  return { problem: undefined, signInProblem: undefined };
}

export const DUO_STILL_WAITING_MS = 10_000;
/** "still" once Relay has waited ten seconds on the same `key`; resets when `key` changes, idle when it is undefined. */
export function useWaitStage(key: string | undefined): "waiting" | "still" {
  const [still, setStill] = useState<string>();
  useEffect(() => {
    if (key === undefined) return;
    const timer = setTimeout(() => setStill(key), DUO_STILL_WAITING_MS);
    return () => clearTimeout(timer);
  }, [key]);
  return key !== undefined && still === key ? "still" : "waiting";
}

export type DuoBrowserStatus = "launching" | "waiting" | "error";
export function useDuoBrowser(operationId: string | undefined, served: ServedOnboardingPort) {
  const [status, setStatus] = useState<DuoBrowserStatus>("waiting");
  return { status: operationId === undefined ? "error" as const : status, async open(reopen = false) {
    if (!operationId) { setStatus("error"); return; }
    setStatus("launching");
    try { const result = await (reopen ? served.reopenBrowser() : served.showBrowser()); setStatus(result.state === PROFILE_ONBOARDING_STATE ? "waiting" : "error"); }
    catch { setStatus("error"); }
  } };
}

type ProfileAccountDeletion = { state: "idle" } | { state: "deleting" } | { state: "uncertain" }
  | { state: "refused"; code: Extract<PublicProfileState, { state: "refused" | "error" }>["code"] };

/** The profile gate's own refusals: this page cannot sign in at all, so it shows no form. */
const PAGE_REFUSALS = new Set<string>(["DASHBOARD_FRONTEND_NOT_OWNED", "PROFILE_SESSION_STALE"]);

export function usePublicProfileSession(client: DashboardClient, enabled: boolean) {
  const [readRevision, setReadRevision] = useState(0);
  const [settlement, setSettlement] = useState<{ client: DashboardClient; state?: PublicProfileState; failure: boolean; gate?: boolean;
    signInRefusal?: Extract<PublicProfileState, { state: "refused" }> }>();
  const state = enabled && settlement?.client === client ? settlement.state : undefined;
  const failure = enabled && settlement?.client === client && settlement.failure;
  const generation = useRef(0);
  const live = useRef(false);
  const busy = useRef(false);
  const initialRead = useRef(true);
  const active = state?.state === "active" ? state : undefined;
  const selection = useMemo(() => ({ client, enabled, profileId: active?.profileId, epoch: active?.epoch, duoState: active?.duoState }), [client, enabled, active?.profileId, active?.epoch, active?.duoState]);
  const currentSelection = useRef(selection); currentSelection.current = selection;
  const [deletion, setDeletion] = useState<{ selection: typeof selection; outcome: ProfileAccountDeletion }>();
  const deletionRef = useRef<typeof deletion>(undefined);
  const accountDeletion: ProfileAccountDeletion = deletion?.selection === selection ? deletion.outcome : { state: "idle" };
  const settle = useCallback((value: PublicProfileState) => {
    const gate = initialRead.current;
    initialRead.current = false;
    setSettlement(current => {
      const pending = current?.client === client && awaitingLogout(current.state) ? current.state : undefined;
      if (pending !== undefined && (pending.state === "cancelling" || pending.state === "refused")) {
        // The lifecycle decides: a wait keeps the log out and its last counts, a sign-in answer shows beside it, and only a terminal reply ends it.
        const step = profilePendingStep("logout", value);
        const busyCounts = (step === "wait" && (value.state === "cancelling" || value.state === "refused") ? value.busyCounts : undefined) ?? pending.busyCounts;
        const counted = <T extends PublicProfileState>(kept: T): T => busyCounts === undefined ? kept : { ...kept, busyCounts };
        if (value.state === "refused" && step !== "terminal") {
          return { ...current!, state: counted(value.code === "PROFILE_LOGOUT_BLOCKED" && pending.state === "refused" ? value : pending),
            signInRefusal: step === "wait" ? current!.signInRefusal : value };
        }
        if (value.state === "cancelling" && (pending.state !== "cancelling" || value.operationId === pending.operationId)) {
          return { client, state: counted(value), failure: false, gate: current!.gate, signInRefusal: current!.signInRefusal };
        }
      }
      const retained = current?.client === client && current.state?.state === PROFILE_ONBOARDING_STATE && (value.state === "refused" || value.state === "error");
      const parsedCode = ProfileOnboardingBrowserFailureCodeSchema.safeParse(value.state === "refused" || value.state === "error" ? value.code : undefined);
      const closureUnproved = (value.state === "refused" || value.state === "error") && value.code === "BROWSER_CLOSURE_UNPROVED";
      const browserCode = parsedCode.success ? parsedCode.data : closureUnproved ? "DUO_SETUP_STOP_FAILED" as const : undefined;
      const retainedState = retained && current.state?.state === PROFILE_ONBOARDING_STATE && browserCode !== undefined
        ? { ...current.state, browser: { state: "failed" as const, generation: current.state.browser.generation, code: browserCode } } : current?.state;
      return { client, state: retained ? retainedState : value, failure: retained && (closureUnproved || browserCode === undefined), gate: retained ? current?.gate : gate };
    });
  }, [client]);
  useEffect(() => {
    live.current = enabled; busy.current = false;
    if (!enabled) return;
    initialRead.current = true;
    const lifetime = generation;
    const request = ++generation.current;
    void client.readProfileSession().then(value => {
      if (live.current && generation.current === request) settle(value);
    }, () => { if (live.current && generation.current === request) setSettlement(current => current?.client === client ? { ...current, failure: true } : { client, failure: true }); });
    return () => { live.current = false; lifetime.current++; };
  }, [client, enabled, settle]);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    let reading: number | undefined;
    const unsubscribe = client.subscribeProfileSessionStale(() => {
      if (!current || !live.current || busy.current || reading === generation.current || currentSelection.current.profileId === undefined) return;
      const request = ++generation.current;
      reading = request;
      setSettlement({ client, failure: false });
      void client.readProfileSession().then(value => {
        if (current && live.current && generation.current === request) settle(value);
      }, () => {
        if (current && live.current && generation.current === request) setSettlement({ client, failure: true });
      }).finally(() => { if (reading === request) reading = undefined; });
    });
    return () => { current = false; unsubscribe(); };
  }, [client, enabled, settle]);
  const onboarding = state?.state === PROFILE_ONBOARDING_STATE ? state : undefined;
  const settleRead = useCallback((value: PublicProfileState, expected: ProfileOnboardingState) => {
    if (value.state !== PROFILE_ONBOARDING_STATE || value.operationId !== expected.operationId || value.profileId !== expected.profileId) {
      if (value.state === "signed-out" || value.state === "refused" && value.code === "PROFILE_SESSION_STALE") settle({ state: "signed-out" });
      else if (value.state === "refused" || value.state === "error") settle(value);
      else setSettlement(current => current?.client === client ? { ...current, failure: true } : current);
      return;
    }
    settle(value); setReadRevision(revision => revision + 1);
  }, [client, settle]);
  useEffect(() => {
    if (!enabled || !onboarding) return;
    let reading = false;
    const timer = window.setInterval(() => {
      if (busy.current || reading) return;
      reading = true;
      const request = ++generation.current;
      void client.readProfileSession().then(value => {
        if (live.current && generation.current === request) {
          if (value.state === "active" && value.profileId === onboarding.profileId) settle(value);
          else settleRead(value, onboarding);
        }
      }, () => { if (live.current && generation.current === request) setSettlement(current => current?.client === client ? { ...current, failure: true } : current); }).finally(() => { reading = false; });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [client, enabled, onboarding, settle, settleRead]);
  const loggingOut = awaitingLogout(state);
  const pendingLogout = state?.state === "cancelling" ? state.operationId : undefined;
  const closureUnproved = closureUncertain(state);
  const recovering = Boolean(failure) && state === undefined || closureUnproved;
  const awaitingSession = recovering || loggingOut || state?.state === "refused" || state?.state === "error" || state?.state === "signed-out" && state.resumable === true;
  useEffect(() => {
    if (!enabled || !awaitingSession) return;
    let reading = false;
    const timer = window.setInterval(() => {
      if (busy.current || reading) return;
      reading = true;
      const request = generation.current;
      // A read that reports the log out held, or the session still active after a refused log out, means the session is not revoked
      // yet, so only asking again moves it on. Only a poll that is still current asks: a newer sign-in or a disposed page sends nothing.
      const askAgain = (value: PublicProfileState) => value.state === "refused" && value.code === "PROFILE_LOGOUT_BLOCKED" || value.state === "active" && pendingLogout === undefined;
      void client.readProfileSession().then(value => live.current && generation.current === request && loggingOut && askAgain(value) ? client.logOutProfile() : value).then(value => {
        if (live.current && generation.current === request && (value.state === "active" || recovering && (value.state === PROFILE_ONBOARDING_STATE || value.state === "signed-out") || loggingOut && !staleRead(value) && (value.state !== "cancelling" || pendingLogout === undefined || value.operationId === pendingLogout))) settle(value);
      }, () => {}).finally(() => { reading = false; });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [client, enabled, awaitingSession, loggingOut, pendingLogout, recovering, settle]);
  const unavailable = Boolean(failure) || closureUnproved;
  const scope = useMemo(() => ({ client, unavailable, operationId: onboarding?.operationId, profileId: onboarding?.profileId, failure }), [client, onboarding?.operationId, onboarding?.profileId, failure, unavailable]);
  const currentScope = useRef(scope); currentScope.current = scope;
  const port = useMemo<ServedOnboardingPort>(() => {
    const run = async (action: (port: ServedOnboardingPort) => Promise<PublicProfileState>, recover: "view" | "browser" | undefined = undefined) => {
      if (!live.current || currentScope.current !== scope || unavailable && recover === undefined) throw new Error("ONBOARDING_SCOPE_REPLACED");
      const request = ++generation.current;
      busy.current = true;
      try {
        let draft = onboarding;
        if (recover === "view" && failure && onboarding) {
          const value = await client.readProfileSession();
          if (!live.current || generation.current !== request || currentScope.current !== scope) throw new Error("ONBOARDING_SCOPE_REPLACED");
          if (value.state !== PROFILE_ONBOARDING_STATE || value.operationId !== onboarding.operationId || value.profileId !== onboarding.profileId) {
            settleRead(value, onboarding); throw new Error("ONBOARDING_SCOPE_REPLACED");
          }
          draft = value;
        }
        const result = await action(createServedOnboardingPort(client, value => {
          if (live.current && generation.current === request && currentScope.current === scope) settle(value);
        }, draft));
        if (!live.current || generation.current !== request) throw new Error("ONBOARDING_SCOPE_REPLACED");
        return result;
      } finally { if (generation.current === request) busy.current = false; }
    };
    return { validate: validateOnboarding, onboarding, unavailable, authorityScope: scope, readRevision,
      submit: (step, details) => run(port => port.submit(step, details)),
      resume: () => run(port => port.resume()),
      complete: () => run(port => port.complete()), cancel: () => run(port => port.cancel()),
      cancelDuo: (method, attemptId) => run(port => port.cancelDuo(method, attemptId)),
      reopenBrowser: () => run(port => port.reopenBrowser(), "browser"),
      showBrowser: () => run(port => port.showBrowser(), "view"), openPortal: () => run(port => port.openPortal()),
      start: method => run(port => port.start(method)), confirmDuo: scope => run(port => port.confirmDuo(scope)),
    };
  }, [client, onboarding, scope, settle, settleRead, failure, readRevision, unavailable]);
  const refusal = settlement?.client === client && settlement.gate === true && state?.state === "refused" && PAGE_REFUSALS.has(state.code) ? state.code : undefined;
  const servedPort = useMemo<ServedOnboardingPort>(() => refusal === undefined ? port : Object.freeze({ ...port, refusal }), [port, refusal]);
  const signInRefusal = enabled && settlement?.client === client ? settlement.signInRefusal : undefined;
  return { state, failure, port: servedPort, accountDeletion, signInRefusal,
    deleteAccount: async (): Promise<void> => {
      if (!live.current || currentSelection.current !== selection || active?.duoState !== "ready" || busy.current || deletionRef.current?.selection === selection) return;
      const request = ++generation.current; busy.current = true;
      const publish = (outcome: ProfileAccountDeletion) => {
        const value = { selection, outcome }; deletionRef.current = value; setDeletion(value);
      };
      const current = () => live.current && generation.current === request && currentSelection.current === selection;
      publish({ state: "deleting" });
      try {
        const value = await client.deleteProfileAccount({ confirmed: true, expectedProfileId: active.profileId, expectedEpoch: active.epoch });
        if (!current()) return;
        if (value.state === "signed-out") settle(value);
        else if (value.state === "refused" || value.state === "error") publish({ state: "refused", code: value.code });
        else publish({ state: "uncertain" });
      } catch {
        if (current()) publish({ state: "uncertain" });
      } finally { if (generation.current === request) busy.current = false; }
    },
    logout: async (): Promise<void> => {
      if (deletionRef.current?.selection === selection) return;
      const request = ++generation.current; busy.current = true;
      try { const value = await client.logOutProfile(); if (live.current && generation.current === request) settle(value); }
      catch { if (live.current && generation.current === request) setSettlement({ client, failure: true }); }
      finally { if (generation.current === request) busy.current = false; }
    },
  };
}

export function useServedDuoSetup(port?: ServedOnboardingPort) {
  const [method, setMethod] = useState<ProfileOnboardingMethod>("key");
  const [pending, setPending] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const generation = useRef(0);
  const child = useRef<Window | null>(null);
  const draft = port?.onboarding;
  const current = useRef({ port, method }); current.current = { port, method };
  const matchesConfirmation = (scope: DuoConfirmationScope): boolean => {
    const latest = current.current, active = latest.port?.onboarding;
    return !latest.port?.unavailable && latest.port?.authorityScope === scope.authorityScope && generation.current === scope.generation && latest.method === scope.method
      && active?.operationId === scope.operationId && active.profileId === scope.profileId
      && active.methods[scope.method].state === "pending" && active.methods[scope.method].attemptId === scope.attemptId;
  };
  useEffect(() => { const lifetime = generation; generation.current++; setPending(false); setUnavailable(false); return () => { lifetime.current++; child.current?.close(); child.current = null; }; }, [draft?.operationId, port?.authorityScope]);
  const run = async (action: () => Promise<PublicProfileState>) => {
    if (pending || !port) return;
    const request = ++generation.current; setPending(true); setUnavailable(false);
    try {
      const result = await action();
      if (request === generation.current) { setUnavailable(result.state !== PROFILE_ONBOARDING_STATE); return result; }
    }
    catch { if (request === generation.current) setUnavailable(true); }
    finally { if (request === generation.current) setPending(false); }
  };
  return { methods: { key: draft?.methods.key.state === "complete" },
    connected: draft !== undefined && !port?.unavailable, unavailable: unavailable || port?.unavailable || draft?.methods[method].state === "unknown" || draft?.methods[method].state === "unavailable", listening: pending || draft?.methods[method].state === "pending", method, setMethod(next: ProfileOnboardingMethod) { if (next !== current.current.method) generation.current++; setMethod(next); }, matchesConfirmation,
    dismissConfirmation(scope: DuoConfirmationScope) { if (scope.generation === generation.current) generation.current++; },
    returnToParent() { const opener = window.opener as WindowProxy | null; opener?.focus(); },
    cancel() { const attemptId = draft?.methods[method].attemptId; if (port && attemptId) void run(() => port.cancelDuo(method, attemptId)); },
    open(capture: boolean) {
      if (!port || !draft || port.unavailable) return;
      if (!capture) { void run(() => port.openPortal()); return; }
      if (draft.methods[method].state === "idle") void run(() => port.start(method));
    },
    async start(selected: ProfileOnboardingMethod): Promise<DuoConfirmationScope | undefined> {
      const latest = current.current.port, active = latest?.onboarding;
      if (!latest || !active || latest.unavailable) return;
      const result = active.methods[selected].state === "idle" ? await run(() => latest.start(selected)) : active;
      if (result?.state !== PROFILE_ONBOARDING_STATE || result.operationId !== active.operationId || result.profileId !== active.profileId) return;
      const attempt = result.methods[selected];
      if (attempt.state !== "pending" || !attempt.attemptId) return;
      return { operationId: result.operationId, profileId: result.profileId, method: selected, attemptId: attempt.attemptId, generation: ++generation.current, authorityScope: latest.authorityScope };
    },
    confirm(scope: DuoConfirmationScope) {
      if (!matchesConfirmation(scope)) { setUnavailable(true); return; }
      const latest = current.current.port;
      if (latest) void run(() => latest.confirmDuo(scope));
    },
  };
}

const asDraft = (state: DuoReenrolState): ProfileOnboardingState => ({ ...state, state: PROFILE_ONBOARDING_STATE });
const reenrolFailure = (error: unknown): string => {
  const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
  return operatorFailureSentence(code === undefined ? "PROFILE_DUO_REENROL_UNCERTAIN" : code);
};

/** Drives Duo re-enrolment for the signed-in profile and exposes it as the setup window's served port. */
export function useDuoReenrol(client: DashboardClient, enabled: boolean) {
  const [loaded, setLoaded] = useState<{ client: DashboardClient; draft: DuoReenrolState }>();
  const state = enabled && loaded?.client === client ? loaded.draft : undefined;
  const [unavailable, setUnavailable] = useState(false);
  const live = useRef(false);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useEffect(() => { if (!enabled) setLoaded(undefined); }, [enabled]);
  const operationId = state?.operationId, profileId = state?.profileId;
  const scope = useMemo(() => ({ client, operationId, profileId, enabled, pending: undefined as "duo-switch" | "duo-cancel" | undefined, closing: false, closed: false, revision: 0, counts: undefined as ProfileBusyCounts | undefined }), [client, operationId, profileId, enabled]);
  const currentScope = useRef(scope); currentScope.current = scope;
  const current = useCallback(() => live.current && enabled && currentScope.current === scope && !scope.closed, [enabled, scope]);
  const [switchState, setSwitchState] = useState<{ scope: typeof scope; feedback?: string | undefined; switching: boolean; waiting: boolean }>();
  const finish = useCallback(async (action: "complete" | "cancel", automatic = false): Promise<PublicProfileState> => {
    if (!current() || operationId === undefined || scope.closing) throw new Error("ONBOARDING_SCOPE_REPLACED");
    const operation = action === "complete" ? "duo-switch" : "duo-cancel";
    scope.closing = true;
    scope.revision++;
    // The click ends any earlier wait, so a cancel sends no further commit; the shown wait and its counts stay until this request settles.
    scope.pending = undefined;
    if (action === "complete") setSwitchState(previous => ({ scope, switching: true, waiting: previous?.scope === scope && previous.waiting, feedback: previous?.scope === scope ? previous.feedback : undefined }));
    let feedback: string | undefined;
    try {
      const result = await (action === "complete" ? client.commitProfileDuoReenrol({ operationId }) : client.cancelProfileDuoReenrol({ operationId }));
      if (!current()) throw new Error("ONBOARDING_SCOPE_REPLACED");
      if (result.state === "refused" || result.state === "error") {
        if (profilePendingStep(operation, result) === "wait") {
          scope.pending = operation;
          // A wait without counts keeps the last counted reason until a newer count or the operation ends.
          scope.counts = result.busyCounts ?? scope.counts;
          feedback = reenrolWait(operation, scope.counts);
        } else if (action === "complete") feedback = profileFailureSentence(result);
        throw Object.assign(new Error(result.code), { code: result.code });
      }
      if (result.state !== "active" || result.profileId !== profileId || result.duoState !== "ready") throw new Error("ONBOARDING_SCOPE_REPLACED");
      scope.closed = true;
      setLoaded(undefined);
      return result;
    } catch (error) {
      // Only a terminal cancel reply clears the wait; a failed switch keeps its line. A retried cancel has no click to answer, so its terminal refusal is shown here.
      if (current()) setSwitchState(scope.pending !== undefined || action === "complete" ? { scope, switching: false, waiting: scope.pending !== undefined, feedback: feedback ?? reenrolFailure(error) }
        : automatic ? { scope, switching: false, waiting: false, feedback: `Duo setup not cancelled. ${reenrolFailure(error)}` } : undefined);
      throw error;
    } finally { scope.closing = false; }
  }, [client, current, operationId, profileId, scope]);
  useEffect(() => {
    if (operationId === undefined) return;
    let reading = false;
    const endPending = (feedback?: string) => {
      scope.pending = undefined;
      setSwitchState(feedback === undefined ? undefined : { scope, switching: false, waiting: false, feedback });
    };
    const poll = async () => {
      if (reading || scope.closing || !current()) return;
      reading = true;
      const revision = scope.revision;
      try {
        // A waiting cancellation is asked again until it settles; no read or commit is sent for it.
        if (scope.pending === "duo-cancel") { await finish("cancel", true).catch(() => {}); return; }
        const next = await client.readProfileDuoReenrol({ operationId });
        if (!current() || scope.revision !== revision) return;
        if (next.profileId !== profileId) { endPending(); setUnavailable(true); return; }
        setLoaded({ client, draft: next }); setUnavailable(false);
        if (scope.pending === "duo-switch" && next.step === "ready") await finish("complete").catch(() => {});
      } catch (error) {
        if (!current() || scope.revision !== revision) return;
        if (waitError(error)) {
          // A waiting read carries the newest counts: the notice follows them and no commit is sent.
          const counts = error instanceof DashboardClientError ? error.busyCounts : undefined;
          if (scope.pending !== undefined && counts !== undefined) {
            scope.counts = counts;
            setSwitchState({ scope, switching: false, waiting: true, feedback: reenrolWait(scope.pending, counts) });
          }
          return;
        }
        // A refusal that is not a wait is terminal: the draft is gone, so no switch or cancellation follows it.
        if (error instanceof Error && "kind" in error && error.kind === "http") endPending(reenrolFailure(error));
        setUnavailable(true);
      }
      finally { reading = false; }
    };
    const timer = window.setInterval(() => { void poll(); }, 1000);
    return () => window.clearInterval(timer);
  }, [client, current, finish, operationId, profileId, scope]);
  const reenrolSwitch = switchState?.scope === scope ? switchState : undefined;
  const port = useMemo<ServedOnboardingPort | undefined>(() => {
    if (state === undefined) return undefined;
    const step = async (action: () => Promise<DuoReenrolState>) => {
      if (!current() || scope.closing) throw new Error("ONBOARDING_SCOPE_REPLACED");
      const revision = ++scope.revision;
      const next = await action();
      if (!current() || scope.revision !== revision || next.profileId !== state.profileId) throw new Error("ONBOARDING_SCOPE_REPLACED");
      setLoaded({ client, draft: next });
      return asDraft(next);
    };
    const id = { operationId: state.operationId };
    const refused = () => Promise.reject(new Error("ONBOARDING_DRAFT_REQUIRED"));
    return Object.freeze<ServedOnboardingPort>({ reenrol: true, reenrolSwitch, validate: validateOnboarding, onboarding: asDraft(state), unavailable, authorityScope: scope,
      complete: () => finish("complete"), cancel: () => finish("cancel"),
      cancelDuo: (method, attemptId) => step(() => client.cancelProfileDuoReenrolAttempt({ ...id, method, attemptId })),
      showBrowser: () => step(() => client.showProfileDuoReenrolBrowser(id)),
      reopenBrowser: () => step(() => client.reopenProfileDuoReenrolBrowser({ ...id, generation: state.browser.generation })),
      openPortal: () => step(() => client.openProfileDuoReenrolPortal(id)),
      start: method => step(() => client.startProfileDuoReenrol({ ...id, method })),
      confirmDuo: confirmation => step(() => client.confirmProfileDuoReenrol({ operationId: confirmation.operationId, method: confirmation.method, attemptId: confirmation.attemptId, operatorConfirmed: true })),
      resume: refused, submit: refused });
  }, [client, current, finish, reenrolSwitch, state, unavailable, scope]);
  return { port,
    /** Resolves to the backend's sentence when the re-enrolment could not open. */
    async begin(this: void): Promise<string | undefined> {
      try { const next = await client.beginProfileDuoReenrol(); if (current()) { setUnavailable(false); setLoaded({ client, draft: next }); } return undefined; }
      catch (error) { return reenrolFailure(error); }
    } };
}
