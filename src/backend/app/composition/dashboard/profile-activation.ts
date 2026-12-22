import { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { PROFILE_WAIT_CODES, PublicProfileStateSchema, type PublicProfileState } from "../../../../models/profiles/public-profile.js";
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
import type { OpeningRefusal, ProfileContext } from "./profile-context.js";
const selectedPath = (request: Request): boolean => {
  const path = new URL(request.url).pathname;
  return (path.startsWith("/api/") && !path.startsWith("/api/v1/profile/") && path !== "/api/v1/environment") || path.startsWith("/events") || path.startsWith("/artifacts");
};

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
  const { sessions, profileRuntime, clock, publicFailure } = ctx;
  const open = async (): Promise<OpeningRefusal | undefined> => {
    sessions.transitioning = true;
    try {
      const result = profileRuntime.storage.session.openInstallationPerson({ createWorkspace: true, at: clock.now().toISOString() });
      if (result.state !== "active") {
        const { code, busyCounts } = result;
        return { status: PROFILE_WAIT_CODES.has(code) ? 409 : 200, body: PublicProfileStateSchema.parse({ state: "refused", code, busyCounts }) };
      }
      await mountActive(result);
      return undefined;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return publicFailure(error);
    } finally { sessions.transitioning = false; }
  };
  return async (): Promise<OpeningRefusal | "opened" | "signed-out"> => {
    if (sessions.opening === undefined && !sessions.transitioning) sessions.opening = open();
    const refused = await sessions.opening;
    return refused ?? (sessions.selection === undefined ? "signed-out" : "opened");
  };
}
