import { useEffect, useRef, useState } from "react";
import { PROFILE_ONBOARDING_STATE } from "../../../models/profiles/public-profile.js";
import type { ProfileOnboardingMethod, PublicProfileState } from "../../../models/profiles/public-profile.js";
import { DashboardClientError } from "../../client/errors.js";
import { type DuoConfirmationScope, type ServedOnboardingPort } from "./onboarding-model.js";
import { sameDraft } from "./onboarding-profile-state.js";

const DUO_STILL_WAITING_MS = 10_000;

export function useStillWaiting(key: string | undefined): boolean {
  const [still, setStill] = useState<string>();
  useEffect(() => {
    if (key === undefined) return;
    const timer = setTimeout(() => setStill(key), DUO_STILL_WAITING_MS);
    return () => clearTimeout(timer);
  }, [key]);
  return key !== undefined && still === key;
}

type DuoBrowserStatus = "launching" | "waiting" | "error";
export function useDuoBrowser(operationId: string | undefined, served: ServedOnboardingPort) {
  const [status, setStatus] = useState<DuoBrowserStatus>("waiting");
  return { status: operationId === undefined ? "error" as const : status, async open(reopen = false) {
    if (!operationId) {
      setStatus("error");
      return;
    }
    setStatus("launching");
    try {
      const result = await (reopen ? served.reopenBrowser() : served.showBrowser());
      setStatus(result.state === PROFILE_ONBOARDING_STATE ? "waiting" : "error");
    } catch {
      setStatus("error");
    }
  } };
}

function confirmationMatches(port: ServedOnboardingPort | undefined, method: ProfileOnboardingMethod, generation: number, scope: DuoConfirmationScope): boolean {
  const active = port?.onboarding, attempt = active?.methods[scope.method];
  return !port?.unavailable && port?.authorityScope === scope.authorityScope && generation === scope.generation && method === scope.method
    && sameDraft(active, scope) && attempt?.state === "pending" && attempt.attemptId === scope.attemptId;
}

type SetupAction = "portal" | "setup";

export function refusedHttp(error: unknown): boolean {
  if (!(error instanceof DashboardClientError) || error.kind !== "http") return false;
  const { status } = error;
  return status !== undefined && status >= 400 && status < 500 && status !== 408
    && error.code !== "COMMAND_OUTCOME_UNCERTAIN" && error.code !== "PROFILE_DUO_REENROL_UNCERTAIN";
}

function actionFailure(action: SetupAction, refused = false): string {
  if (action === "setup") return refused ? "Could not add the device, try again" : "Check the setup status before continuing";
  return refused ? "Could not open Duo, wait for Relay to finish" : "Check the setup browser before opening Duo again";
}

function awaitingRead(held: ServedOnboardingPort | undefined, port: ServedOnboardingPort | undefined) {
  return held && (port?.unavailable || (held.readRevision ?? held.onboarding) === (port?.readRevision ?? port?.onboarding));
}

function useSetupRequests(port: ServedOnboardingPort | undefined) {
  const [pending, setPending] = useState<SetupAction>();
  const [failure, setFailure] = useState<string>();
  const [held, hold] = useState<ServedOnboardingPort>();
  const latest = useRef(port);
  latest.current = port;
  const running = useRef(false);
  const generation = useRef(0);
  const waiting = awaitingRead(held, port);
  if (held && !waiting) {
    hold(undefined);
    setFailure(undefined);
  }
  useEffect(() => {
    const lifetime = generation;
    generation.current++;
    running.current = false;
    setPending(undefined);
    setFailure(undefined);
    return () => { lifetime.current++; };
  }, [port?.onboarding?.operationId, port?.onboarding?.profileId, port?.authorityScope]);
  const run = async (action: () => Promise<PublicProfileState>, kind: SetupAction = "setup") => {
    if (running.current || waiting || !port) return;
    running.current = true;
    const request = ++generation.current;
    setPending(kind);
    setFailure(undefined);
    const fail = (refused: boolean) => {
      if (!refused && kind === "setup") hold(latest.current);
      setFailure(actionFailure(kind, refused));
    };
    try {
      const result = await action();
      if (request === generation.current) {
        const draft = port.onboarding;
        if (!draft || !sameDraft(result, draft)) fail(result.state === "refused" && result.code !== "COMMAND_OUTCOME_UNCERTAIN");
        return result;
      }
    } catch (error) {
      if (request === generation.current) fail(refusedHttp(error));
    } finally {
      if (request === generation.current) {
        running.current = false;
        setPending(undefined);
      }
    }
  };
  return { pending: waiting ? "checking" as const : pending, failure, setFailure, generation, run, current: latest };
}

type SetupRun = (action: () => Promise<PublicProfileState>) => Promise<PublicProfileState | undefined>;

async function startAttempt(latest: ServedOnboardingPort | undefined, selected: ProfileOnboardingMethod, run: SetupRun, generation: { current: number }): Promise<DuoConfirmationScope | undefined> {
  const active = latest?.onboarding;
  if (!latest || !active || latest.unavailable || active.browser.state !== "open") return;
  const { operationId, profileId } = active;
  const result = active.methods[selected].state === "idle" ? await run(() => latest.start(selected)) : active;
  if (!sameDraft(result, active)) return;
  const { state: started, attemptId } = result.methods[selected];
  if (started !== "pending" || !attemptId) return;
  return { operationId, profileId, method: selected, attemptId, generation: ++generation.current, authorityScope: latest.authorityScope };
}

export function useServedDuoSetup(port?: ServedOnboardingPort) {
  const method = "key";
  const { pending, failure, setFailure, generation, run, current } = useSetupRequests(port);
  const draft = port?.onboarding, attempt = draft?.methods[method], state = attempt?.state;
  const matchesConfirmation = (scope: DuoConfirmationScope): boolean => confirmationMatches(current.current, method, generation.current, scope);
  return { methods: { key: draft?.methods.key.state === "complete" },
    connected: draft !== undefined && !port?.unavailable, pending, failure, listening: pending === "setup" || state === "pending",
    matchesConfirmation, observed: attempt?.ceremonyObserved === true,
    dismissConfirmation(scope: DuoConfirmationScope) { if (scope.generation === generation.current) generation.current++; },
    returnToParent() {
      const opener = window.opener as WindowProxy | null;
      opener?.focus();
    },
    cancel() {
      const attemptId = attempt?.attemptId;
      if (port && attemptId) void run(() => port.cancelDuo(method, attemptId));
    },
    open(capture: boolean) {
      if (!port || !draft || port.unavailable || draft.browser.state !== "open") return;
      if (!capture) {
        void run(() => port.openPortal(), "portal");
        return;
      }
      if (state === "idle") void run(() => port.start(method));
    },
    start: (selected: ProfileOnboardingMethod) => startAttempt(current.current, selected, run, generation),
    confirm(scope: DuoConfirmationScope) {
      if (!matchesConfirmation(scope) || !current.current?.onboarding?.methods[scope.method].ceremonyObserved) {
        setFailure(actionFailure("setup"));
        return;
      }
      const latest = current.current;
      if (latest) void run(() => latest.confirmDuo(scope));
    },
  };
}
