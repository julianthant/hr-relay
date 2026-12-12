import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { PROFILE_ONBOARDING_STATE } from "../../../models/profiles/public-profile.js";
import type { ProfileOnboardingState, PublicProfileState } from "../../../models/profiles/public-profile.js";
import type { DashboardClient } from "../../client/index.js";
import { createServedOnboardingPort, validateOnboarding, type ServedOnboardingPort } from "./onboarding-model.js";
import { nextSettlement, sessionView, waitFlags, type SessionSettlement } from "./onboarding-settlement.js";
import { useProfileAccountActions } from "./onboarding-account-model.js";

const staleRead = (value: PublicProfileState): boolean => value.state === "refused" && value.code === "PROFILE_SESSION_STALE";

export type SessionCore = Readonly<{
  client: DashboardClient; enabled: boolean; generation: RefObject<number>; live: RefObject<boolean>; busy: RefObject<boolean>;
  settle: (value: PublicProfileState) => void; setSettlement: Dispatch<SetStateAction<SessionSettlement | undefined>>;
}>;
type SettleRead = (value: PublicProfileState, expected: ProfileOnboardingState) => void;

function useInitialSessionRead({ client, enabled, generation, live, busy, settle, setSettlement }: SessionCore, initialRead: RefObject<boolean>) {
  useEffect(() => {
    live.current = enabled; busy.current = false;
    if (!enabled) return;
    initialRead.current = true;
    const lifetime = generation;
    const request = ++generation.current;
    const failed = () => setSettlement(current => current?.client === client ? { ...current, failure: true } : { client, failure: true });
    void client.readProfileSession().then(value => {
      if (live.current && generation.current === request) settle(value);
    }, () => { if (live.current && generation.current === request) failed(); });
    return () => { live.current = false; lifetime.current++; };
  }, [client, enabled, settle]);
}

function useStaleSessionReads({ client, enabled, generation, live, busy, settle, setSettlement }: SessionCore, profileId: RefObject<string | undefined>) {
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    let reading: number | undefined;
    const read = (request: number) => client.readProfileSession().then(value => {
      if (current && live.current && generation.current === request) settle(value);
    }, () => {
      if (current && live.current && generation.current === request) setSettlement({ client, failure: true });
    }).finally(() => { if (reading === request) reading = undefined; });
    const unsubscribe = client.subscribeProfileSessionStale(() => {
      if (!current || !live.current || busy.current || reading === generation.current || profileId.current === undefined) return;
      const request = ++generation.current;
      reading = request;
      setSettlement({ client, failure: false });
      void read(request);
    });
    return () => { current = false; unsubscribe(); };
  }, [client, enabled, settle]);
}

function useOnboardingPoll({ client, enabled, generation, live, busy, settle, setSettlement }: SessionCore, onboarding: ProfileOnboardingState | undefined, settleRead: SettleRead) {
  useEffect(() => {
    if (!enabled || !onboarding) return;
    let reading = false;
    const failed = () => setSettlement(current => current?.client === client ? { ...current, failure: true } : current);
    const settleValue = (value: PublicProfileState) => {
      if (value.state === "active" && value.profileId === onboarding.profileId) settle(value);
      else settleRead(value, onboarding);
    };
    const timer = window.setInterval(() => {
      if (busy.current || reading) return;
      reading = true;
      const request = ++generation.current;
      void client.readProfileSession().then(value => { if (live.current && generation.current === request) settleValue(value); },
        () => { if (live.current && generation.current === request) failed(); }).finally(() => { reading = false; });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [client, enabled, onboarding, settle, settleRead]);
}

type Awaiting = Readonly<{ awaitingSession: boolean; loggingOut: boolean; pendingLogout: string | undefined; recovering: boolean }>;

function settlesWait(value: PublicProfileState, { loggingOut, pendingLogout, recovering }: Awaiting): boolean {
  if (value.state === "active") return true;
  if (recovering && (value.state === PROFILE_ONBOARDING_STATE || value.state === "signed-out")) return true;
  return loggingOut && !staleRead(value) && (value.state !== "cancelling" || pendingLogout === undefined || value.operationId === pendingLogout);
}

function useAwaitingSessionPoll({ client, enabled, generation, live, busy, settle }: SessionCore, awaiting: Awaiting) {
  const { awaitingSession, loggingOut, pendingLogout, recovering } = awaiting;
  useEffect(() => {
    if (!enabled || !awaitingSession) return;
    let reading = false;
    const wait = { awaitingSession, loggingOut, pendingLogout, recovering };
    const askAgain = (value: PublicProfileState) => value.state === "refused" && value.code === "PROFILE_LOGOUT_BLOCKED" || value.state === "active" && pendingLogout === undefined;
    const current = (request: number) => live.current && generation.current === request;
    const timer = window.setInterval(() => {
      if (busy.current || reading) return;
      reading = true;
      const request = generation.current;
      void client.readProfileSession().then(value => current(request) && loggingOut && askAgain(value) ? client.logOutProfile() : value).then(value => {
        if (current(request) && settlesWait(value, wait)) settle(value);
      }, () => {}).finally(() => { reading = false; });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [client, enabled, awaitingSession, loggingOut, pendingLogout, recovering, settle]);
}

type PortScope = Readonly<{ client: DashboardClient; unavailable: boolean; operationId: string | undefined; profileId: string | undefined; failure: boolean }>;
type RunContext = Readonly<{ core: SessionCore; scope: PortScope; currentScope: RefObject<PortScope>; onboarding: ProfileOnboardingState | undefined; settleRead: SettleRead }>;

async function readRecoveredDraft({ core, scope, currentScope, onboarding, settleRead }: RunContext, request: number): Promise<ProfileOnboardingState | undefined> {
  if (!scope.failure || !onboarding) return onboarding;
  const value = await core.client.readProfileSession();
  if (!core.live.current || core.generation.current !== request || currentScope.current !== scope) throw new Error("ONBOARDING_SCOPE_REPLACED");
  if (value.state !== PROFILE_ONBOARDING_STATE || value.operationId !== onboarding.operationId || value.profileId !== onboarding.profileId) {
    settleRead(value, onboarding); throw new Error("ONBOARDING_SCOPE_REPLACED");
  }
  return value;
}

async function runServed(context: RunContext, action: (port: ServedOnboardingPort) => Promise<PublicProfileState>, recover?: "view" | "browser"): Promise<PublicProfileState> {
  const { core, scope, currentScope, onboarding } = context;
  if (!core.live.current || currentScope.current !== scope || scope.unavailable && recover === undefined) throw new Error("ONBOARDING_SCOPE_REPLACED");
  const request = ++core.generation.current;
  core.busy.current = true;
  try {
    const draft = recover === "view" ? await readRecoveredDraft(context, request) : onboarding;
    const result = await action(createServedOnboardingPort(core.client, value => {
      if (core.live.current && core.generation.current === request && currentScope.current === scope) core.settle(value);
    }, draft));
    if (!core.live.current || core.generation.current !== request) throw new Error("ONBOARDING_SCOPE_REPLACED");
    return result;
  } finally { if (core.generation.current === request) core.busy.current = false; }
}

function useSessionPort(core: SessionCore, input: { onboarding: ProfileOnboardingState | undefined; failure: boolean; unavailable: boolean; readRevision: number; settleRead: SettleRead }) {
  const { client } = core;
  const { onboarding, failure, unavailable, readRevision, settleRead } = input;
  const scope = useMemo(() => ({ client, unavailable, operationId: onboarding?.operationId, profileId: onboarding?.profileId, failure }), [client, onboarding?.operationId, onboarding?.profileId, failure, unavailable]);
  const currentScope = useRef(scope); currentScope.current = scope;
  return useMemo<ServedOnboardingPort>(() => {
    const context: RunContext = { core, scope, currentScope, onboarding, settleRead };
    const run = (action: (port: ServedOnboardingPort) => Promise<PublicProfileState>, recover?: "view" | "browser") => runServed(context, action, recover);
    return { validate: validateOnboarding, onboarding, unavailable, authorityScope: scope, readRevision,
      submit: (step, details) => run(port => port.submit(step, details)),
      resume: () => run(port => port.resume()),
      complete: () => run(port => port.complete()), cancel: () => run(port => port.cancel()),
      cancelDuo: (method, attemptId) => run(port => port.cancelDuo(method, attemptId)),
      reopenBrowser: () => run(port => port.reopenBrowser(), "browser"),
      showBrowser: () => run(port => port.showBrowser(), "view"), openPortal: () => run(port => port.openPortal()),
      start: method => run(port => port.start(method)), confirmDuo: scope => run(port => port.confirmDuo(scope)),
    };
  }, [core.client, core.settle, onboarding, scope, settleRead, readRevision, unavailable]);
}

function useSettleRead({ client, settle, setSettlement }: SessionCore, setReadRevision: Dispatch<SetStateAction<number>>): SettleRead {
  return useCallback((value: PublicProfileState, expected: ProfileOnboardingState) => {
    if (value.state === PROFILE_ONBOARDING_STATE && value.operationId === expected.operationId && value.profileId === expected.profileId) {
      settle(value); setReadRevision(revision => revision + 1);
      return;
    }
    if (value.state === "signed-out" || value.state === "refused" && value.code === "PROFILE_SESSION_STALE") settle({ state: "signed-out" });
    else if (value.state === "refused" || value.state === "error") settle(value);
    else setSettlement(current => current?.client === client ? { ...current, failure: true } : current);
  }, [client, settle]);
}

export function usePublicProfileSession(client: DashboardClient, enabled: boolean) {
  const [readRevision, setReadRevision] = useState(0);
  const [settlement, setSettlement] = useState<SessionSettlement>();
  const generation = useRef(0), live = useRef(false), busy = useRef(false), initialRead = useRef(true);
  const settle = useCallback((value: PublicProfileState) => {
    const gate = initialRead.current;
    initialRead.current = false;
    setSettlement(current => nextSettlement(current, value, client, gate));
  }, [client]);
  const core = useMemo<SessionCore>(() => ({ client, enabled, generation, live, busy, settle, setSettlement }), [client, enabled, settle]);
  const { state, failure, active, onboarding, refusal, signInRefusal } = sessionView(settlement, client, enabled);
  const account = useProfileAccountActions(core, active);
  const profileId = useRef(active?.profileId); profileId.current = active?.profileId;
  useInitialSessionRead(core, initialRead);
  useStaleSessionReads(core, profileId);
  const settleRead = useSettleRead(core, setReadRevision);
  useOnboardingPoll(core, onboarding, settleRead);
  const { closureUnproved, wait } = waitFlags(state, failure);
  useAwaitingSessionPoll(core, wait);
  const port = useSessionPort(core, { onboarding, failure, unavailable: failure || closureUnproved, readRevision, settleRead });
  const servedPort = useMemo<ServedOnboardingPort>(() => refusal === undefined ? port : Object.freeze({ ...port, refusal }), [port, refusal]);
  return { state, failure, port: servedPort, accountDeletion: account.accountDeletion, signInRefusal,
    deleteAccount: account.deleteAccount, logout: account.logout };
}
