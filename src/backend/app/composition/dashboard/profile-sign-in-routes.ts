import { Hono, type Context } from "hono";
import type { z } from "zod";
import { DeleteProfileAccountRequestSchema, PROFILE_ONBOARDING_STATE, ProfileLoginRequestSchema, PublicProfileStateSchema, PROFILE_PENDING_REPLIES, PROFILE_WAIT_CODES, type ProfilePendingState, type ProfileRequestKind, type PublicProfileState } from "../../../../models/profiles/public-profile.js";
import { ProfileSessionRefusedError } from "../../../profiles/profile-errors.js";
import { assertMaintenanceCustodyAvailable } from "../../../storage/maintenance/custody-availability.js";
import type { createSoloRequestIdentityCheckpoint } from "../../../transports/http/request-identity.js";
import type { ProfileContext, Selection } from "./profile-context.js";
import type { profileAdmission } from "./profile-activation.js";
type App = Hono<{ Variables: { requestActorId: ReturnType<ReturnType<typeof createSoloRequestIdentityCheckpoint>["identify"]> } }>;
const waitStatus = (state: PublicProfileState): 200 | 409 => state.state === "refused" && PROFILE_WAIT_CODES.has(state.code) ? 409 : 200;

export function transitionGuard(ctx: ProfileContext) {
  const { sessions, carries, profileRuntime } = ctx;
  const pendingState = (request: Request): { state: ProfilePendingState; profileId: string } | undefined => {
    if (sessions.selection !== undefined && carries(request, sessions.selection.sessionId)) {
      const state = sessions.transitioning ? "logout-draining" : profileRuntime.logout.logoutHeld(sessions.selection.profileId) ? "logout-held" : undefined;
      return state === undefined ? undefined : { state, profileId: sessions.selection.profileId };
    }
    return sessions.pending !== undefined && sessions.transitioning && carries(request, sessions.pending.sessionId) ? { state: "logout-resuming", profileId: sessions.pending.profileId } : undefined;
  };
  const waitThrough = (request: Request, ask: ProfileRequestKind): void => {
    const held = pendingState(request);
    if (held === undefined) return;
    const replies: Partial<Record<ProfileRequestKind, "PROFILE_LOGOUT_BLOCKED" | "PROFILE_TRANSITION_BLOCKED">> = PROFILE_PENDING_REPLIES[held.state];
    const code = replies[ask];
    if (code !== undefined) throw new ProfileSessionRefusedError(code, { busyCounts: profileRuntime.logout.busyCounts(held.profileId) });
  };
  return waitThrough;
}

type Wait = ReturnType<typeof transitionGuard>;

function checkLogout(ctx: ProfileContext, request: Request, deleting: boolean, waitThrough: Wait) {
  const { sessions, current, carries } = ctx;
  if (!deleting) waitThrough(request, "logout");
  const owner = sessions.selection ?? sessions.pending;
  if (owner === undefined || !carries(request, owner.sessionId)) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
  return sessions.selection === undefined ? undefined : current(request);
}

function checkDeletion(ctx: ProfileContext, active: Selection | undefined, deletion: z.infer<typeof DeleteProfileAccountRequestSchema>) {
  const { sessions } = ctx;
  const target = active ?? sessions.pending;
  if (target === undefined || target.profileId !== deletion.expectedProfileId || target.epoch !== deletion.expectedEpoch) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
  try { assertMaintenanceCustodyAvailable("account-deletion"); }
  catch (cause) { throw new ProfileSessionRefusedError("PROFILE_ACCOUNT_DELETION_REFUSED", { cause }); }
}

async function drainSelection(ctx: ProfileContext, active: Selection, deleting: boolean) {
  const { sessions, profileRuntime, clock } = ctx;
  await profileRuntime.storage.session.closeDuoReenrol(active.profileId).catch((error: unknown) => {
    if (error instanceof ProfileSessionRefusedError && error.code === "PROFILE_DUO_REENROL_BUSY") {
      throw new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED", { busyCounts: profileRuntime.logout.busyCounts(active.profileId) });
    }
    throw error;
  });
  await active.runtime.drainForLogout();
  const result = profileRuntime.storage.session.logOut(active.token, { at: clock.now().toISOString() });
  if (result.state !== "cancelling" || result.operationId === undefined) throw new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED", {
    busyCounts: result.state === "signed-out" ? undefined : result.busyCounts,
  });
  sessions.pending = { sessionId: active.sessionId, operationId: result.operationId, profileId: active.profileId, epoch: active.epoch, runtime: active.runtime, deleting };
  sessions.selection = undefined;
}

export function logoutHandler(ctx: ProfileContext, waitThrough: Wait) {
  const { sessions, machine, profileRuntime } = ctx;
  const endSession = async (c: Context, deleting: boolean) => {
    const deletion = deleting ? DeleteProfileAccountRequestSchema.parse(await c.req.json()) : undefined;
    const active = checkLogout(ctx, c.req.raw, deleting, waitThrough);
    if (sessions.transitioning && active === undefined && !deleting && sessions.pending?.deleting === false) {
      return c.json(PublicProfileStateSchema.parse({ state: "cancelling", operationId: sessions.pending.operationId, busyCounts: profileRuntime.logout.busyCounts(sessions.pending.profileId) }));
    }
    if (sessions.transitioning) throw new ProfileSessionRefusedError("PROFILE_TRANSITION_BLOCKED");
    if (deletion !== undefined) checkDeletion(ctx, active, deletion);
    sessions.completedDraft = undefined;
    sessions.transitioning = true;
    try {
      if (active !== undefined) {
        await drainSelection(ctx, active, deleting);
      }
      const operation = sessions.pending;
      if (operation === undefined || operation.deleting !== deleting) throw new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED");
      await operation.runtime.detach();
      await profileRuntime.logout.awaitClosurePreparation(operation.profileId);
      const result = profileRuntime.storage.session.resumeLogout(operation.operationId);
      if (result.state !== "signed-out") {
        const unsettled = PublicProfileStateSchema.parse({ busyCounts: result.busyCounts, ...(result.state === "refused"
          ? { state: "refused", code: result.code } : { state: "cancelling", operationId: operation.operationId }) });
        return c.json(unsettled, waitStatus(unsettled));
      }
      if (operation.deleting) {
        profileRuntime.storage.session.deleteLoggedOutAccount(operation.operationId);
        sessions.opening = undefined;
      }
      sessions.pending = undefined;

      return c.json(PublicProfileStateSchema.parse({ state: "signed-out", signUpRequired: machine.readProfileRegistry().profiles.length === 0 }));
    } finally { sessions.transitioning = false; }
  };
  return endSession;
}

function checkPendingLogin(ctx: ProfileContext, request: Request, operation: ProfileContext["sessions"]["pending"], moving: boolean) {
  const { profileRuntime, carries } = ctx;
  const authorized = operation !== undefined && carries(request, operation.sessionId);
  if (operation !== undefined && (moving || operation.deleting || !authorized)) throw new ProfileSessionRefusedError("PROFILE_TRANSITION_BLOCKED", {
    busyCounts: authorized ? profileRuntime.logout.busyCounts(operation.profileId) : undefined,
  });
}

export function registerSignIn(app: App, ctx: ProfileContext, waitThrough: Wait, actions: {
  admitProfile: ReturnType<typeof profileAdmission>; endSession: ReturnType<typeof logoutHandler>;
}) {
  const { sessions, profileRuntime, clock, issue, resumeHeader, sessionHeader, credential } = ctx;
  const { admitProfile, endSession } = actions;
  const signIn = async (c: Context, body?: { login: unknown }): Promise<Response> => {
    waitThrough(c.req.raw, "sign-in");
    const operation = sessions.pending, mounted = sessions.selection, moving = sessions.transitioning;
    checkPendingLogin(ctx, c.req.raw, operation, moving);
    const arrived: unknown = moving || body !== undefined ? undefined : await c.req.json();
    const read = body ?? (moving ? undefined : { login: arrived });
    if (sessions.transitioning !== moving || sessions.pending !== operation || sessions.selection !== mounted) return signIn(c, read);
    if (operation !== undefined) {
      profileRuntime.storage.session.confirmPendingLogoutLogin({ ...ProfileLoginRequestSchema.parse(read?.login), at: clock.now().toISOString() }, operation);
      return endSession(c, false);
    }
    const admitted = await admitProfile("signin", c.req.raw, read?.login);
    if (admitted.session !== undefined) issue(c, admitted.session);
    return c.json(admitted.result, waitStatus(admitted.result));
  };
  app.post("/api/v1/profile/sign-in", c => signIn(c));
  app.post("/api/v1/profile/resume", async c => {
    const admitted = await admitProfile("resume", c.req.raw);
    if (admitted.session !== undefined) issue(c, admitted.session, c.req.header(resumeHeader));
    return c.json(admitted.result, waitStatus(admitted.result));
  });
  app.post("/api/v1/profile/sign-up", async c => {
    const admitted = await admitProfile("signup", c.req.raw);
    if (admitted.session !== undefined) issue(c, admitted.session);
    if (admitted.result.state === PROFILE_ONBOARDING_STATE && sessions.onboardingSelection !== undefined) {
      c.header("cache-control", "no-store");
      c.header(sessionHeader, credential(c.req.raw, sessions.onboardingSelection.sessionId, "draft"));
    }
    return c.json(admitted.result, waitStatus(admitted.result));
  });
}
