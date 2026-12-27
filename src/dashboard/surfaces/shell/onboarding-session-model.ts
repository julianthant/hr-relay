import { useEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { ProfileOnboardingState, PublicProfileState } from "../../../models/profiles/public-profile.js";
import { systemClock } from "../../../rules/time/clock.js";
import type { DashboardClient } from "../../client/index.js";
import { readWithDeadline } from "../../client/read-deadline.js";
import { isFinalSignedOut } from "../../client/profile-wire.js";
import { STARTUP_READ_DEADLINE_MS } from "../../state/use-bootstrap.js";
import { createServedOnboardingPort, scopeReplaced, type ServedOnboardingPort } from "./onboarding-model.js";
import { closureUncertain, failedState, sameDraft } from "./onboarding-profile-state.js";
import { nextSettlement, readSession, readWaitingSession, sessionView, staleRead, type RetryGate, type SessionSettlement } from "./onboarding-settlement.js";
import { runExclusive, useProfileAccountActions } from "./onboarding-account-model.js";

export type SessionCore = Readonly<{
  client: DashboardClient; enabled: boolean; live: RefObject<boolean>; busy: RefObject<boolean>; generation: RefObject<number>;
  read: () => Promise<PublicProfileState>; watch: (request: number) => () => boolean; settle: (value: PublicProfileState) => void;
  settleRead: (value: PublicProfileState, expected: ProfileOnboardingState) => void; fail: (startupFailure?: boolean) => void; restart: (failure: boolean) => void;
}>;

function useSessionCore(client: DashboardClient, enabled: boolean, setSettlement: Dispatch<SetStateAction<SessionSettlement | undefined>>, setReadRevision: Dispatch<SetStateAction<number>>) {
  const generation = useRef(0), live = useRef(false), busy = useRef(false), initialRead = useRef(true), lifetime = useRef<AbortController>(undefined);
  const core = useMemo<SessionCore>(() => ({ client, enabled, live, busy, generation,
    watch: request => () => live.current && generation.current === request,
    read: () => readWithDeadline(signal => client.readProfileSession(signal), "DASHBOARD_READ_FAILED", STARTUP_READ_DEADLINE_MS, lifetime.current?.signal),
    settle: value => {
      const gate = initialRead.current;
      initialRead.current = false;
      setSettlement(current => nextSettlement(current, value, client, gate));
    },
    settleRead(value, expected) {
      if (sameDraft(value, expected)) {
        this.settle(value);
        setReadRevision(revision => revision + 1);
      } else if (value.state === "signed-out" || staleRead(value)) this.settle({ state: "signed-out" });
      else if (failedState(value)) this.settle(value);
      else this.fail();
    },
    fail: (startupFailure = false) => setSettlement(current => ({ ...(current?.client === client ? current : {}), client, failure: true, startupFailure })),
    restart: failure => {
      initialRead.current = true;
      setSettlement({ client, failure });
    },
  }), [client, enabled, setSettlement, setReadRevision]);
  useEffect(() => {
    live.current = enabled;
    busy.current = false;
    if (!enabled) return;
    initialRead.current = true;
    const controller = new AbortController();
    lifetime.current = controller;
    const { generation: requests, live: sessionLive } = core;
    const current = core.watch(++requests.current);
    queueMicrotask(() => { if (current()) void readSession(core, current, core.settle, true); });
    return () => {
      sessionLive.current = false;
      requests.current++;
      controller.abort();
    };
  }, [core, enabled]);
  return core;
}

function useStaleSessionReads(core: SessionCore, profileId: RefObject<string | undefined>) {
  useEffect(() => {
    const { generation } = core;
    if (!core.enabled) return;
    let subscribed = true, reading: number | undefined;
    const unsubscribe = core.client.subscribeProfileSessionStale(() => {
      if (!subscribed || !core.live.current || core.busy.current || reading === generation.current || profileId.current === undefined) return;
      const request = ++generation.current, current = core.watch(request);
      reading = request;
      core.restart(false);
      void readSession(core, () => subscribed && current()).finally(() => { if (reading === request) reading = undefined; });
    });
    return () => {
      subscribed = false;
      unsubscribe();
    };
  }, [core, profileId]);
}

export function everySecond(blocked: () => boolean, read: (stop: () => void) => Promise<void>, gate?: RetryGate): () => void {
  const origin = systemClock.monotonicMs();
  const start = (delay = 1000) => window.setInterval(delay === 1000 ? tick : align, delay);
  let reading = false, timer: number | undefined = start();
  function align() {
    window.clearInterval(timer);
    timer = start();
    tick();
  }
  function tick() {
    if (gate?.idle && document.visibilityState === "hidden") {
      gate.resume = resume;
      if (reading) return;
      window.clearInterval(timer);
      timer = undefined;
      document.addEventListener("visibilitychange", resume, { once: true });
      return;
    }
    if (reading || blocked()) return;
    if (gate) delete gate.resume;
    reading = true;
    void read(stop).finally(() => {
      reading = false;
      if (gate?.resume !== resume) return;
      if (!gate.idle) resume();
      else if (document.visibilityState === "hidden") tick();
    });
  }
  function resume() {
    if (reading) return;
    if (timer === undefined) {
      stop();
      timer = start(1000 - Math.floor((systemClock.monotonicMs() - origin) % 1000));
    }
    tick();
  }
  function stop() {
    if (gate?.resume === resume) delete gate.resume;
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", resume);
  }
  return stop;
}

function useSessionPoll(core: SessionCore, { onboarding, wait }: ReturnType<typeof sessionView>) {
  const { idle, awaitingSession, loggingOut, pendingLogout, recovering } = wait, gate = useRef<RetryGate>({ idle });
  useEffect(() => {
    gate.current.idle = idle;
    if (!idle) gate.current.resume?.();
  }, [idle]);
  useEffect(() => {
    if (!core.enabled) return;
    const blocked = () => core.busy.current;
    if (onboarding) return everySecond(blocked, () => readSession(core, core.watch(++core.generation.current), value => {
      if (value.state === "active" && value.profileId === onboarding.profileId) core.settle(value);
      else core.settleRead(value, onboarding);
    }));
    if (!awaitingSession) return;
    const retry = gate.current;
    return everySecond(blocked, stop => readWaitingSession(core, { loggingOut, pendingLogout, recovering }, retry, stop), retry);
  }, [core, onboarding, awaitingSession, loggingOut, pendingLogout, recovering]);
}

function useSessionPort(core: SessionCore, { state, onboarding, failure }: ReturnType<typeof sessionView>, readRevision: number) {
  const { client } = core, unavailable = failure || closureUncertain(state);
  const scope = useMemo(() => ({ client, unavailable, operationId: onboarding?.operationId, profileId: onboarding?.profileId, failure }),
    [client, onboarding?.operationId, onboarding?.profileId, failure, unavailable]);
  const currentScope = useRef(scope);
  currentScope.current = scope;
  return useMemo<ServedOnboardingPort>(() => {
    const recoveredDraft = async (inScope: () => boolean) => {
      if (!failure || !onboarding) return onboarding;
      const value = await client.readProfileSession();
      if (!inScope()) throw scopeReplaced();
      if (sameDraft(value, onboarding)) return value;
      core.settleRead(value, onboarding);
      throw scopeReplaced();
    };
    const run = async (action: (port: ServedOnboardingPort) => Promise<PublicProfileState>, recover?: "view" | "browser" | "cancel") => {
      if (!core.live.current || currentScope.current !== scope || unavailable && (recover === undefined || recover === "cancel")) throw scopeReplaced();
      return runExclusive(core, async current => {
        const inScope = () => current() && currentScope.current === scope;
        const draft = recover === "view" ? await recoveredDraft(inScope) : onboarding;
        let reopen = false;
        const result = await action(createServedOnboardingPort(client, value => {
          if (!inScope()) return;
          reopen = recover === "cancel" && isFinalSignedOut(value);
          if (!reopen) core.settle(value);
        }, draft));
        if (reopen && inScope()) {
          core.restart(false);
          await readSession(core, current);
        }
        if (!current()) throw scopeReplaced();
        return result;
      });
    };
    return { onboarding, unavailable, authorityScope: scope, readRevision,
      complete: () => run(port => port.complete()), cancel: () => run(port => port.cancel(), "cancel"),
      cancelDuo: (method, attemptId) => run(port => port.cancelDuo(method, attemptId)),
      reopenBrowser: () => run(port => port.reopenBrowser(), "browser"),
      showBrowser: () => run(port => port.showBrowser(), "view"), openPortal: () => run(port => port.openPortal()),
      start: method => run(port => port.start(method)), confirmDuo: scope => run(port => port.confirmDuo(scope)),
    };
  }, [client, core, failure, onboarding, scope, readRevision, unavailable]);
}

export function usePublicProfileSession(client: DashboardClient, enabled: boolean) {
  const [readRevision, setReadRevision] = useState(0);
  const [settlement, setSettlement] = useState<SessionSettlement>();
  const core = useSessionCore(client, enabled, setSettlement, setReadRevision);
  const view = sessionView(settlement, client, enabled), { state, failure, active, refusal, signInRefusal } = view;
  const account = useProfileAccountActions(core, active), profileId = useRef(active?.profileId);
  profileId.current = active?.profileId;
  useStaleSessionReads(core, profileId);
  useSessionPoll(core, view);
  const port = useSessionPort(core, view, readRevision);
  const servedPort = useMemo<ServedOnboardingPort>(() => refusal === undefined ? port : Object.freeze({ ...port, refusal }), [port, refusal]);
  return { ...account, settleProfile: core.settle, state, failure, refusal, port: servedPort, signInRefusal };
}
