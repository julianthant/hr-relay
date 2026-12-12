import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { PROFILE_ONBOARDING_STATE } from "../../../models/profiles/public-profile.js";
import type { ProfileOnboardingState, PublicProfileState } from "../../../models/profiles/public-profile.js";
import type { DashboardClient } from "../../client/index.js";
import { createServedOnboardingPort, failedState, scopeReplaced, validateOnboarding, type ServedOnboardingPort } from "./onboarding-model.js";
import { nextSettlement, sessionView, waitFlags, type SessionSettlement } from "./onboarding-settlement.js";
import { runExclusive, useProfileAccountActions } from "./onboarding-account-model.js";

const staleRead = (value: PublicProfileState): boolean => value.state === "refused" && value.code === "PROFILE_SESSION_STALE";

export type SessionCore = Readonly<{
  client: DashboardClient; enabled: boolean; live: RefObject<boolean>; busy: RefObject<boolean>; generation: RefObject<number>;
  watch: (request: number) => () => boolean; settle: (value: PublicProfileState) => void; fail: () => void; restart: (failure: boolean) => void;
}>;
type SettleRead = (value: PublicProfileState, expected: ProfileOnboardingState) => void;

function readSession(core: SessionCore, current: () => boolean, settle = core.settle): Promise<void> {
  return core.client.readProfileSession().then(value => { if (current()) settle(value); }, () => { if (current()) core.fail(); });
}

function useSessionCore(client: DashboardClient, enabled: boolean, setSettlement: Dispatch<SetStateAction<SessionSettlement | undefined>>) {
  const generation = useRef(0), live = useRef(false), busy = useRef(false), initialRead = useRef(true);
  const core = useMemo<SessionCore>(() => ({ client, enabled, live, busy, generation,
    watch: request => () => live.current && generation.current === request,
    settle: value => {
      const gate = initialRead.current;
      initialRead.current = false;
      setSettlement(current => nextSettlement(current, value, client, gate));
    },
    fail: () => setSettlement(current => current?.client === client ? { ...current, failure: true } : { client, failure: true }),
    restart: failure => setSettlement({ client, failure }),
  }), [client, enabled, setSettlement]);
  useEffect(() => {
    live.current = enabled; busy.current = false;
    if (!enabled) return;
    initialRead.current = true;
    const lifetime = generation;
    const current = core.watch(++generation.current);
    void readSession(core, current);
    return () => { live.current = false; lifetime.current++; };
  }, [core, enabled]);
  return core;
}

function useStaleSessionReads(core: SessionCore, profileId: RefObject<string | undefined>) {
  useEffect(() => {
    const { generation } = core;
    if (!core.enabled) return;
    let subscribed = true;
    let reading: number | undefined;
    const unsubscribe = core.client.subscribeProfileSessionStale(() => {
      if (!subscribed || !core.live.current || core.busy.current || reading === generation.current || profileId.current === undefined) return;
      const request = ++generation.current, current = core.watch(request);
      reading = request;
      core.restart(false);
      void readSession(core, () => subscribed && current()).finally(() => { if (reading === request) reading = undefined; });
    });
    return () => { subscribed = false; unsubscribe(); };
  }, [core, profileId]);
}

export function everySecond(blocked: () => boolean, read: () => Promise<void>): () => void {
  let reading = false;
  const timer = window.setInterval(() => {
    if (reading || blocked()) return;
    reading = true;
    void read().finally(() => { reading = false; });
  }, 1000);
  return () => window.clearInterval(timer);
}

function useOnboardingPoll(core: SessionCore, onboarding: ProfileOnboardingState | undefined, settleRead: SettleRead) {
  useEffect(() => {
    if (!core.enabled || !onboarding) return;
    return everySecond(() => core.busy.current, () => readSession(core, core.watch(++core.generation.current), value => {
      if (value.state === "active" && value.profileId === onboarding.profileId) core.settle(value);
      else settleRead(value, onboarding);
    }));
  }, [core, onboarding, settleRead]);
}

type Awaiting = ReturnType<typeof waitFlags>["wait"];

function settlesWait(value: PublicProfileState, loggingOut: boolean, pendingLogout: string | undefined, recovering: boolean): boolean {
  if (value.state === "active") return true;
  if (recovering && (value.state === PROFILE_ONBOARDING_STATE || value.state === "signed-out")) return true;
  return loggingOut && !staleRead(value) && (value.state !== "cancelling" || pendingLogout === undefined || value.operationId === pendingLogout);
}

function useAwaitingSessionPoll(core: SessionCore, { awaitingSession, loggingOut, pendingLogout, recovering }: Awaiting) {
  useEffect(() => {
    const { client } = core;
    if (!core.enabled || !awaitingSession) return;
    const askAgain = (value: PublicProfileState) => value.state === "refused" && value.code === "PROFILE_LOGOUT_BLOCKED" || value.state === "active" && pendingLogout === undefined;
    return everySecond(() => core.busy.current, () => {
      const current = core.watch(core.generation.current);
      return client.readProfileSession().then(value => current() && loggingOut && askAgain(value) ? client.logOutProfile() : value).then(value => {
        if (current() && settlesWait(value, loggingOut, pendingLogout, recovering)) core.settle(value);
      }, () => {});
    });
  }, [core, awaitingSession, loggingOut, pendingLogout, recovering]);
}

function useSessionPort(core: SessionCore, input: { onboarding: ProfileOnboardingState | undefined; failure: boolean; unavailable: boolean; readRevision: number; settleRead: SettleRead }) {
  const { client } = core;
  const { onboarding, failure, unavailable, readRevision, settleRead } = input;
  const scope = useMemo(() => ({ client, unavailable, operationId: onboarding?.operationId, profileId: onboarding?.profileId, failure }), [client, onboarding?.operationId, onboarding?.profileId, failure, unavailable]);
  const currentScope = useRef(scope); currentScope.current = scope;
  return useMemo<ServedOnboardingPort>(() => {
    const recoveredDraft = async (inScope: () => boolean) => {
      if (!failure || !onboarding) return onboarding;
      const value = await client.readProfileSession();
      if (!inScope()) throw scopeReplaced();
      if (value.state === PROFILE_ONBOARDING_STATE && value.operationId === onboarding.operationId && value.profileId === onboarding.profileId) return value;
      settleRead(value, onboarding); throw scopeReplaced();
    };
    const run = async (action: (port: ServedOnboardingPort) => Promise<PublicProfileState>, recover?: "view" | "browser") => {
      if (!core.live.current || currentScope.current !== scope || unavailable && recover === undefined) throw scopeReplaced();
      return runExclusive(core, async current => {
        const inScope = () => current() && currentScope.current === scope;
        const draft = recover === "view" ? await recoveredDraft(inScope) : onboarding;
        const result = await action(createServedOnboardingPort(client, value => { if (inScope()) core.settle(value); }, draft));
        if (!current()) throw scopeReplaced();
        return result;
      });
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
  }, [client, core, failure, onboarding, scope, settleRead, readRevision, unavailable]);
}

export function usePublicProfileSession(client: DashboardClient, enabled: boolean) {
  const [readRevision, setReadRevision] = useState(0);
  const [settlement, setSettlement] = useState<SessionSettlement>();
  const core = useSessionCore(client, enabled, setSettlement);
  const { state, failure, active, onboarding, refusal, signInRefusal } = sessionView(settlement, client, enabled);
  const account = useProfileAccountActions(core, active);
  const profileId = useRef(active?.profileId); profileId.current = active?.profileId;
  useStaleSessionReads(core, profileId);
  const settleRead = useCallback<SettleRead>((value, expected) => {
    if (value.state === PROFILE_ONBOARDING_STATE && value.operationId === expected.operationId && value.profileId === expected.profileId) {
      core.settle(value); setReadRevision(revision => revision + 1);
    } else if (value.state === "signed-out" || staleRead(value)) core.settle({ state: "signed-out" });
    else if (failedState(value)) core.settle(value);
    else core.fail();
  }, [core]);
  useOnboardingPoll(core, onboarding, settleRead);
  const { closureUnproved, wait } = waitFlags(state, failure);
  useAwaitingSessionPoll(core, wait);
  const port = useSessionPort(core, { onboarding, failure, unavailable: failure || closureUnproved, readRevision, settleRead });
  const servedPort = useMemo<ServedOnboardingPort>(() => refusal === undefined ? port : Object.freeze({ ...port, refusal }), [port, refusal]);
  return { ...account, state, failure, port: servedPort, signInRefusal };
}
