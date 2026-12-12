import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { PROFILE_ONBOARDING_STATE, profilePendingStep } from "../../../models/profiles/public-profile.js";
import type { DuoReenrolState, ProfileBusyCounts, ProfileOnboardingState, PublicProfileState } from "../../../models/profiles/public-profile.js";
import { operatorFailureSentence } from "../../../models/failures/error-catalog.js";
import type { DashboardClient } from "../../client/index.js";
import { DashboardClientError } from "../../client/errors.js";
import { profileFailureSentence, reenrolWait, validateOnboarding, waitError, type ServedOnboardingPort } from "./onboarding-model.js";

type Operation = "duo-switch" | "duo-cancel";
type ReenrolScope = { client: DashboardClient; operationId: string | undefined; profileId: string | undefined; enabled: boolean; pending: Operation | undefined; closing: boolean; closed: boolean; revision: number; counts: ProfileBusyCounts | undefined };
type SwitchState = { scope: ReenrolScope; feedback?: string | undefined; switching: boolean; waiting: boolean };
type Loaded = { client: DashboardClient; draft: DuoReenrolState };
type ReenrolContext = Readonly<{ client: DashboardClient; scope: ReenrolScope; current: () => boolean; setSwitchState: Dispatch<SetStateAction<SwitchState | undefined>>; setLoaded: Dispatch<SetStateAction<Loaded | undefined>>; setUnavailable: (value: boolean) => void }>;
type Finish = (action: "complete" | "cancel", automatic?: boolean) => Promise<PublicProfileState>;

const asDraft = (state: DuoReenrolState): ProfileOnboardingState => ({ ...state, state: PROFILE_ONBOARDING_STATE });
const reenrolFailure = (error: unknown): string => {
  const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
  return operatorFailureSentence(code === undefined ? "PROFILE_DUO_REENROL_UNCERTAIN" : code);
};

function refusedFeedback(scope: ReenrolScope, operation: Operation, result: Extract<PublicProfileState, { state: "refused" | "error" }>): string | undefined {
  if (profilePendingStep(operation, result) === "wait") {
    scope.pending = operation;
    scope.counts = result.busyCounts ?? scope.counts;
    return reenrolWait(operation, scope.counts);
  }
  return operation === "duo-switch" ? profileFailureSentence(result) : undefined;
}

function failedSwitch(scope: ReenrolScope, action: "complete" | "cancel", automatic: boolean, message: string): SwitchState | undefined {
  if (scope.pending !== undefined || action === "complete") return { scope, switching: false, waiting: scope.pending !== undefined, feedback: message };
  return automatic ? { scope, switching: false, waiting: false, feedback: `Duo setup not cancelled. ${message}` } : undefined;
}

function markSwitching(setSwitchState: ReenrolContext["setSwitchState"], scope: ReenrolScope): void {
  setSwitchState(previous => ({ scope, switching: true, waiting: previous?.scope === scope && previous.waiting, feedback: previous?.scope === scope ? previous.feedback : undefined }));
}

async function sendFinish(context: ReenrolContext, operation: Operation, operationId: string, note: { feedback: string | undefined }): Promise<PublicProfileState> {
  const { client, scope, current, setLoaded } = context;
  const result = await (operation === "duo-switch" ? client.commitProfileDuoReenrol({ operationId }) : client.cancelProfileDuoReenrol({ operationId }));
  if (!current()) throw new Error("ONBOARDING_SCOPE_REPLACED");
  if (result.state === "refused" || result.state === "error") {
    note.feedback = refusedFeedback(scope, operation, result);
    throw Object.assign(new Error(result.code), { code: result.code });
  }
  if (result.state !== "active" || result.profileId !== scope.profileId || result.duoState !== "ready") throw new Error("ONBOARDING_SCOPE_REPLACED");
  scope.closed = true;
  setLoaded(undefined);
  return result;
}

async function finishReenrol(context: ReenrolContext, action: "complete" | "cancel", automatic: boolean): Promise<PublicProfileState> {
  const { scope, current, setSwitchState } = context;
  const operationId = scope.operationId;
  if (!current() || operationId === undefined || scope.closing) throw new Error("ONBOARDING_SCOPE_REPLACED");
  const operation: Operation = action === "complete" ? "duo-switch" : "duo-cancel";
  scope.closing = true;
  scope.revision++;
  scope.pending = undefined;
  if (action === "complete") markSwitching(setSwitchState, scope);
  const note: { feedback: string | undefined } = { feedback: undefined };
  try {
    return await sendFinish(context, operation, operationId, note);
  } catch (error) {
    if (current()) setSwitchState(failedSwitch(scope, action, automatic, note.feedback ?? reenrolFailure(error)));
    throw error;
  } finally { scope.closing = false; }
}

function readFailure(context: ReenrolContext, error: unknown): void {
  const { scope, setSwitchState, setUnavailable } = context;
  if (waitError(error)) {
    const counts = error instanceof DashboardClientError ? error.busyCounts : undefined;
    if (scope.pending !== undefined && counts !== undefined) {
      scope.counts = counts;
      setSwitchState({ scope, switching: false, waiting: true, feedback: reenrolWait(scope.pending, counts) });
    }
    return;
  }
  if (error instanceof Error && "kind" in error && error.kind === "http") {
    scope.pending = undefined;
    setSwitchState({ scope, switching: false, waiting: false, feedback: reenrolFailure(error) });
  }
  setUnavailable(true);
}

async function pollReenrol(context: ReenrolContext, finish: Finish, operationId: string): Promise<void> {
  const { client, scope, current, setSwitchState, setLoaded, setUnavailable } = context;
  const revision = scope.revision;
  try {
    if (scope.pending === "duo-cancel") { await finish("cancel", true).catch(() => {}); return; }
    const next = await client.readProfileDuoReenrol({ operationId });
    if (!current() || scope.revision !== revision) return;
    if (next.profileId !== scope.profileId) { scope.pending = undefined; setSwitchState(undefined); setUnavailable(true); return; }
    setLoaded({ client, draft: next }); setUnavailable(false);
    if (scope.pending === "duo-switch" && next.step === "ready") await finish("complete").catch(() => {});
  } catch (error) {
    if (current() && scope.revision === revision) readFailure(context, error);
  }
}

function useReenrolPoll(context: ReenrolContext, finish: Finish) {
  const { scope, current } = context;
  useEffect(() => {
    const operationId = scope.operationId;
    if (operationId === undefined) return;
    let reading = false;
    const poll = async () => {
      if (reading || scope.closing || !current()) return;
      reading = true;
      try { await pollReenrol(context, finish, operationId); } finally { reading = false; }
    };
    const timer = window.setInterval(() => { void poll(); }, 1000);
    return () => window.clearInterval(timer);
  }, [context, finish, scope, current]);
}

function reenrolPort(context: ReenrolContext, state: DuoReenrolState, view: { finish: Finish; reenrolSwitch: SwitchState | undefined; unavailable: boolean }): ServedOnboardingPort {
  const { client, scope, current, setLoaded } = context;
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
  return Object.freeze<ServedOnboardingPort>({ reenrol: true, reenrolSwitch: view.reenrolSwitch, validate: validateOnboarding, onboarding: asDraft(state), unavailable: view.unavailable, authorityScope: scope,
    complete: () => view.finish("complete"), cancel: () => view.finish("cancel"),
    cancelDuo: (method, attemptId) => step(() => client.cancelProfileDuoReenrolAttempt({ ...id, method, attemptId })),
    showBrowser: () => step(() => client.showProfileDuoReenrolBrowser(id)),
    reopenBrowser: () => step(() => client.reopenProfileDuoReenrolBrowser({ ...id, generation: state.browser.generation })),
    openPortal: () => step(() => client.openProfileDuoReenrolPortal(id)),
    start: method => step(() => client.startProfileDuoReenrol({ ...id, method })),
    confirmDuo: confirmation => step(() => client.confirmProfileDuoReenrol({ operationId: confirmation.operationId, method: confirmation.method, attemptId: confirmation.attemptId, operatorConfirmed: true })),
    resume: refused, submit: refused });
}

export function useDuoReenrol(client: DashboardClient, enabled: boolean) {
  const [loaded, setLoaded] = useState<Loaded>();
  if (!enabled && loaded !== undefined) setLoaded(undefined);
  const state = enabled && loaded?.client === client ? loaded.draft : undefined;
  const [unavailable, setUnavailable] = useState(false);
  const live = useRef(false);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const operationId = state?.operationId, profileId = state?.profileId;
  const scope = useMemo<ReenrolScope>(() => ({ client, operationId, profileId, enabled, pending: undefined, closing: false, closed: false, revision: 0, counts: undefined }), [client, operationId, profileId, enabled]);
  const currentScope = useRef(scope); currentScope.current = scope;
  const current = useCallback(() => live.current && enabled && currentScope.current === scope && !scope.closed, [enabled, scope]);
  const [switchState, setSwitchState] = useState<SwitchState>();
  const context = useMemo<ReenrolContext>(() => ({ client, scope, current, setSwitchState, setLoaded, setUnavailable }), [client, scope, current]);
  const finish = useCallback<Finish>((action, automatic = false) => finishReenrol(context, action, automatic), [context]);
  useReenrolPoll(context, finish);
  const reenrolSwitch = switchState?.scope === scope ? switchState : undefined;
  const port = useMemo(() => state === undefined ? undefined : reenrolPort(context, state, { finish, reenrolSwitch, unavailable }), [context, finish, reenrolSwitch, state, unavailable]);
  return { port,
    async begin(this: void): Promise<string | undefined> {
      try { const next = await client.beginProfileDuoReenrol(); if (current()) { setUnavailable(false); setLoaded({ client, draft: next }); } return undefined; }
      catch (error) { return reenrolFailure(error); }
    } };
}
