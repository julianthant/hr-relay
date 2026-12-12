import { useEffect, useRef, useState } from "react";
import { PROFILE_ONBOARDING_STATE } from "../../../models/profiles/public-profile.js";
import type { ProfileOnboardingMethod, PublicProfileState } from "../../../models/profiles/public-profile.js";
import type { DuoConfirmationScope, ServedOnboardingPort } from "./onboarding-model.js";

const DUO_STILL_WAITING_MS = 10_000;

export function useWaitStage(key: string | undefined): "waiting" | "still" {
  const [still, setStill] = useState<string>();
  useEffect(() => {
    if (key === undefined) return;
    const timer = setTimeout(() => setStill(key), DUO_STILL_WAITING_MS);
    return () => clearTimeout(timer);
  }, [key]);
  return key !== undefined && still === key ? "still" : "waiting";
}

type DuoBrowserStatus = "launching" | "waiting" | "error";
export function useDuoBrowser(operationId: string | undefined, served: ServedOnboardingPort) {
  const [status, setStatus] = useState<DuoBrowserStatus>("waiting");
  return { status: operationId === undefined ? "error" as const : status, async open(reopen = false) {
    if (!operationId) { setStatus("error"); return; }
    setStatus("launching");
    try { const result = await (reopen ? served.reopenBrowser() : served.showBrowser()); setStatus(result.state === PROFILE_ONBOARDING_STATE ? "waiting" : "error"); }
    catch { setStatus("error"); }
  } };
}

function confirmationMatches(port: ServedOnboardingPort | undefined, method: ProfileOnboardingMethod, generation: number, scope: DuoConfirmationScope): boolean {
  const active = port?.onboarding, attempt = active?.methods[scope.method];
  return !port?.unavailable && port?.authorityScope === scope.authorityScope && generation === scope.generation && method === scope.method
    && active?.operationId === scope.operationId && active.profileId === scope.profileId && attempt?.state === "pending" && attempt.attemptId === scope.attemptId;
}

function useSetupRequests(port: ServedOnboardingPort | undefined) {
  const [pending, setPending] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const generation = useRef(0);
  useEffect(() => { const lifetime = generation; generation.current++; setPending(false); setUnavailable(false); return () => { lifetime.current++; }; }, [port?.onboarding?.operationId, port?.authorityScope]);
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
  return { pending, unavailable, setUnavailable, generation, run };
}

export function useServedDuoSetup(port?: ServedOnboardingPort) {
  const [method, setMethod] = useState<ProfileOnboardingMethod>("key");
  const { pending, unavailable, setUnavailable, generation, run } = useSetupRequests(port);
  const draft = port?.onboarding, attempt = draft?.methods[method], state = attempt?.state;
  const current = useRef({ port, method }); current.current = { port, method };
  const matchesConfirmation = (scope: DuoConfirmationScope): boolean => confirmationMatches(current.current.port, current.current.method, generation.current, scope);
  return { methods: { key: draft?.methods.key.state === "complete" },
    connected: draft !== undefined && !port?.unavailable, unavailable: unavailable || port?.unavailable === true || state === "unknown" || state === "unavailable", listening: pending || state === "pending",
    method, setMethod(next: ProfileOnboardingMethod) { if (next !== current.current.method) generation.current++; setMethod(next); }, matchesConfirmation,
    dismissConfirmation(scope: DuoConfirmationScope) { if (scope.generation === generation.current) generation.current++; },
    returnToParent() { const opener = window.opener as WindowProxy | null; opener?.focus(); },
    cancel() { const attemptId = attempt?.attemptId; if (port && attemptId) void run(() => port.cancelDuo(method, attemptId)); },
    open(capture: boolean) {
      if (!port || !draft || port.unavailable) return;
      if (!capture) { void run(() => port.openPortal()); return; }
      if (state === "idle") void run(() => port.start(method));
    },
    async start(selected: ProfileOnboardingMethod): Promise<DuoConfirmationScope | undefined> {
      const latest = current.current.port, active = latest?.onboarding;
      if (!latest || !active || latest.unavailable) return;
      const { operationId, profileId } = active;
      const result = active.methods[selected].state === "idle" ? await run(() => latest.start(selected)) : active;
      if (result?.state !== PROFILE_ONBOARDING_STATE || result.operationId !== operationId || result.profileId !== profileId) return;
      const { state: started, attemptId } = result.methods[selected];
      if (started !== "pending" || !attemptId) return;
      return { operationId, profileId, method: selected, attemptId, generation: ++generation.current, authorityScope: latest.authorityScope };
    },
    confirm(scope: DuoConfirmationScope) {
      if (!matchesConfirmation(scope)) { setUnavailable(true); return; }
      const latest = current.current.port;
      if (latest) void run(() => latest.confirmDuo(scope));
    },
  };
}
