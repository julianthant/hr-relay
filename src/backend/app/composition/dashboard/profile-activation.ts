import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { PROFILE_ONBOARDING_STATE, PROFILE_WAIT_CODES, ProfileLoginRequestSchema, ProfileOnboardingStateSchema, ProfileSignUpRequestSchema, PublicProfileStateSchema, type PublicProfileState } from "../../../../models/profiles/public-profile.js";
import { ProfileRuntimeStartFailedError, ProfileSessionRefusedError } from "../../../profiles/profile-errors.js";
import { type ActiveProfileSession } from "../../../profiles/profile-session.js";
import { ProfileBrowserRootRefusalError } from "../../../storage/admission/admission-identity.js";
import { dispatchMountedRequest } from "../../../transports/http/http-server.js";
import type { createSoloRequestIdentityCheckpoint } from "../../../transports/http/request-identity.js";
import type { createDashboardApp } from "../../../transports/http/routes/api.js";
import { wireError } from "../../../transports/http/routes/failure-status.js";
import { RuntimeCustodyUncertainError } from "../../../storage/maintenance/startup-person-stores.js";
import { docsDemoRefuses, type DashboardComposeInput } from "./runtime-contracts.js";
import { composeDashboardRuntime } from "./runtime-startup.js";
import type { OpeningRefusal, ProfileContext, ResumeBinding } from "./profile-context.js";
const selectedPath = (request: Request): boolean => {
  const path = new URL(request.url).pathname;
  return (path.startsWith("/api/") && !path.startsWith("/api/v1/profile/") && path !== "/api/v1/environment") || path.startsWith("/events") || path.startsWith("/artifacts");
};

function hasCurrentSessionCredential(ctx: ProfileContext, mounted: ActiveProfileSession, request: Request): boolean {
  try {
    const selected = ctx.authenticatedSelection(request);
    if (selected.token !== mounted.token || selected.profileId !== mounted.profileId || selected.epoch !== mounted.epoch
      || !ctx.carries(request, selected.sessionId)) return false;
    const registry = ctx.machine.readProfileRegistry();
    return registry.activeProfileId === mounted.profileId && registry.sessionGeneration === mounted.epoch
      && !ctx.sessions.transitioning && ctx.sessions.selection === selected;
  } catch (error) {
    if (!(error instanceof ProfileSessionRefusedError)) throw error;
  }
  return false;
}

function guardedTransport(ctx: ProfileContext, result: ActiveProfileSession): NonNullable<DashboardComposeInput["applicationTransport"]> {
  const { sessions, machine, authenticatedSelection, assertAdmitted, debugEvents, publicFailure, demo } = ctx;
  const guarded = new Hono<{ Variables: { requestActorId: ReturnType<ReturnType<typeof createSoloRequestIdentityCheckpoint>["identify"]> } }>();
  guarded.onError((error, c) => {
    const failure = publicFailure(error);
    debugEvents.emit({ ...failure.body, reason: "profile-request-failed" });
    return c.json(failure.body, failure.status);
  });
  let selectedApp: ReturnType<typeof createDashboardApp> | undefined;
  const admitted = new WeakSet<Request>();
  guarded.all("*", async c => {
    const request = c.req.raw;
    try {
      const selected = authenticatedSelection(request);
      if (selected.token !== result.token || selected.profileId !== result.profileId || selected.epoch !== result.epoch) {
        throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
      }
      await machine.machine.withDashboardRegistryProof(() => {
        if (sessions.transitioning || sessions.selection !== selected) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
        assertAdmitted(request, selected);
      });
      if (sessions.transitioning || sessions.selection !== selected) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
    } catch (error) {
      if (!(error instanceof ProfileSessionRefusedError)) throw error;
      debugEvents.emit({ code: error.code, reason: "profile-session-refused" });
      return c.json(PublicProfileStateSchema.parse({ state: "refused", code: error.code }), 401);
    }
    if (selectedApp === undefined) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
    if (demo && docsDemoRefuses(request)) return c.json(wireError("PROFILE_TRANSITION_BLOCKED", "This demo profile is read-only.", false), 403);
    admitted.add(request);
    try { return dispatchMountedRequest(selectedApp, request); }
    finally { admitted.delete(request); }
  });
  const listener = ctx.listener();
  return { listener: { ...listener, mount: (activeApp, accepts) => { selectedApp = activeApp; return listener.mount(guarded, accepts); } }, accepts: selectedPath,
    hasCurrentSessionCredential: request => hasCurrentSessionCredential(ctx, result, request),
    consumeAdmission: request => { if (!admitted.delete(request)) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE"); } };
}

export function activeMount(ctx: ProfileContext) {
  const { machine, input, resolveApplicationQuit, profileRuntime, sessions, activeState } = ctx;
  const mountActive = async (result: ActiveProfileSession, onInitialPreflight = input.onInitialPreflight): Promise<PublicProfileState> => {
    const row = machine.readProfileRegistry().profiles.find(value => value.profileId === result.profileId);
    if (row === undefined) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
    const runtime = await composeDashboardRuntime({ ...input, onInitialPreflight, requestApplicationQuit: resolveApplicationQuit, profile: { runtime: profileRuntime, token: result.token },
      applicationTransport: guardedTransport(ctx, result) })
      .catch((error: unknown) => {
        if (error instanceof RuntimeCustodyUncertainError || error instanceof ProfileSessionRefusedError || error instanceof ProfileBrowserRootRefusalError) throw error;
        throw new ProfileRuntimeStartFailedError({ cause: error });
      });
    sessions.opening = Promise.resolve(undefined);
    sessions.selection = { sessionId: randomUUID(), token: result.token, profileId: result.profileId, epoch: result.epoch, runtime };
    return activeState(result.profileId, result.epoch);
  };
  return mountActive;
}

export function startupOpening(ctx: ProfileContext, mountActive: ReturnType<typeof activeMount>) {
  const { sessions, machine, profileRuntime, clock, publicFailure } = ctx;
  const open = async (): Promise<OpeningRefusal | undefined> => {
    sessions.transitioning = true;
    try {
      const { installationId, activeProfileId, sessionGeneration } = machine.readProfileRegistry();
      const result = profileRuntime.storage.session.openInstallationPerson({ at: clock.now().toISOString() });
      if (result.state !== "active") {
        const { code, busyCounts } = result;
        return { status: PROFILE_WAIT_CODES.has(code) ? 409 : 200, body: PublicProfileStateSchema.parse({ state: "refused", code, busyCounts }) };
      }
      sessions.openedFrom = activeProfileId === null ? undefined : { installationId, profileId: activeProfileId, epoch: sessionGeneration };
      await mountActive(result);
      return undefined;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return publicFailure(error);
    } finally { sessions.transitioning = false; }
  };
  return async (): Promise<OpeningRefusal | "opened" | "signed-out"> => {
    await Promise.allSettled([sessions.resumeInFlight?.result]);
    if (sessions.opening === undefined && !sessions.transitioning) sessions.opening = open();
    const refused = await sessions.opening;
    return refused ?? (sessions.selection === undefined ? "signed-out" : "opened");
  };
}

type Mode = "signup" | "signin" | "resume";
function signedIn(ctx: ProfileContext, request: Request, mode: Mode, login: unknown): PublicProfileState {
  const { sessions, profileRuntime, clock, carries, activeState } = ctx;
  const mounted = sessions.selection;
  if (mounted === undefined) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
  if (mode === "signin") {
    const fields = ProfileLoginRequestSchema.parse(login);
    const result = profileRuntime.storage.session.signIn({ ...fields, at: clock.now().toISOString() }, mounted.token, carries(request, mounted.sessionId));
    if (result.state !== "active") return { state: "refused", code: result.state === "refused" ? result.code : "PROFILE_TRANSITION_BLOCKED", busyCounts: result.busyCounts };
    if (profileRuntime.logout.logoutHeld(mounted.profileId)) return { state: "refused", code: "PROFILE_TRANSITION_BLOCKED", busyCounts: profileRuntime.logout.busyCounts(mounted.profileId) };
  } else if (mode !== "resume") throw new ProfileSessionRefusedError("PROFILE_TRANSITION_BLOCKED");
  const { token, profileId, epoch } = mounted;
  profileRuntime.storage.assertCurrent(token);
  return PublicProfileStateSchema.parse(activeState(profileId, epoch));
}

async function beginSession(ctx: ProfileContext, request: Request, mode: Mode, auth: { login: unknown; expected: ResumeBinding | undefined }) {
  const { profileRuntime, clock } = ctx;
  const { login, expected } = auth;
  if (mode === "signup") return profileRuntime.storage.session.signUp({ ...ProfileSignUpRequestSchema.parse(await request.json()), createdAt: clock.now().toISOString() });
  if (mode === "resume") {
    if (expected === undefined) throw new ProfileSessionRefusedError("PROFILE_SIGN_IN_REFUSED");
    return profileRuntime.storage.session.resumeSignedInProfile({ at: clock.now().toISOString(), expected });
  }
  const fields = { ...ProfileLoginRequestSchema.parse(login), at: clock.now().toISOString() };
  const signed = profileRuntime.storage.session.signIn(fields);
  if (signed.state !== "cancelling") return signed;
  const continuation = profileRuntime.storage.session.authorizeLogoutContinuation(fields);
  if (continuation.state !== "authorized") return continuation;
  return continuation.resume();
}

function activation(ctx: ProfileContext, mountActive: ReturnType<typeof activeMount>) {
  const { sessions, carries, profileRuntime } = ctx;
  const activate = async (request: Request, mode: "signup" | "signin" | "resume", expected?: ResumeBinding, login?: unknown): Promise<PublicProfileState> => {
    await sessions.opening;
    if (sessions.transitioning || sessions.pending !== undefined) {
      const incumbent = sessions.selection ?? sessions.pending;
      const busyCounts = mode === "signin" && incumbent !== undefined && carries(request, incumbent.sessionId) ? profileRuntime.logout.busyCounts(incumbent.profileId) : undefined;
      throw new ProfileSessionRefusedError("PROFILE_TRANSITION_BLOCKED", { busyCounts });
    }
    if (sessions.selection !== undefined) return signedIn(ctx, request, mode, login);
    sessions.transitioning = true;
    try {
      const result = await beginSession(ctx, request, mode, { login, expected });
      if (result.state === "signed-out") return result;
      if (result.state === "cancelling" && result.operationId !== undefined) return { state: "cancelling" as const, operationId: result.operationId, busyCounts: result.busyCounts };
      if (result.state === PROFILE_ONBOARDING_STATE) {
        sessions.onboardingSelection = { sessionId: randomUUID(), token: result.token, operationId: result.operationId, profileId: result.profileId };
        const { token: _token, ...state } = result;
        return ProfileOnboardingStateSchema.parse(state);
      }
      if (result.state !== "active") return { state: "refused" as const, code: result.code, busyCounts: result.busyCounts };
      return await mountActive(result);
    } finally { sessions.transitioning = false; }
  };
  return activate;
}

export function profileAdmission(ctx: ProfileContext, mountActive: ReturnType<typeof activeMount>) {
  const { sessions, verifiedResumeBinding } = ctx;
  const activate = activation(ctx, mountActive);
  const resume = async (request: Request): Promise<PublicProfileState> => {
    const flight = sessions.resumeInFlight;
    const bound = verifiedResumeBinding(request);
    if (bound === undefined) {
      return { state: "refused", code: "PROFILE_SIGN_IN_REFUSED" };
    }
    if (flight !== undefined) return flight.result;
    const result = activate(request, "resume", bound);
    sessions.resumeInFlight = { predecessor: bound, result };
    try { return await result; } finally { sessions.resumeInFlight = undefined; }
  };
  const admitProfile = async (mode: "signup" | "signin" | "resume", request: Request, login?: unknown) => {
    const activated = await (mode === "resume" ? resume(request) : activate(request, mode, undefined, login));
    const result = PublicProfileStateSchema.parse(activated);
    if (result.state === "active" && (sessions.selection?.profileId !== result.profileId || sessions.selection.epoch !== result.epoch)) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
    return { result, session: result.state === "active" ? sessions.selection : undefined };
  };
  return admitProfile;
}
