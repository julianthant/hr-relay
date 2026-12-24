import { type Context } from "hono";
import type { z } from "zod";
import { DeleteProfileAccountRequestSchema, PublicProfileStateSchema, PROFILE_PENDING_REPLIES, PROFILE_WAIT_CODES, type ProfilePendingState, type ProfileRequestKind, type PublicProfileState } from "../../../../models/profiles/public-profile.js";
import { ProfileSessionRefusedError } from "../../../profiles/profile-errors.js";
import type { AccountDeletionCommit } from "../../../profiles/profile-runtime.js";
import { accountDeletionRecorded, assertAccountDeletionSupported, type AccountDeletionAttempt } from "../../../storage/maintenance/interrupted-account-deletion.js";
import { assertMaintenanceCustodyAvailable } from "../../../storage/maintenance/custody-availability.js";
import type { ProfileContext, Selection } from "./profile-context.js";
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

function checkErasure(ctx: ProfileContext, request: Request) {
  const { sessions, current, carries } = ctx;
  const owner = sessions.selection ?? sessions.pending;
  if (owner === undefined || !carries(request, owner.sessionId)) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
  if (sessions.transitioning) throw new ProfileSessionRefusedError("PROFILE_TRANSITION_BLOCKED");
  if (sessions.selection === undefined) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
  return current(request);
}

function checkDeletion(target: Selection, deletion: z.infer<typeof DeleteProfileAccountRequestSchema>) {
  if (target.profileId !== deletion.expectedProfileId || target.epoch !== deletion.expectedEpoch) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
}

async function closeReenrolment({ sessions, profileRuntime }: ProfileContext, active: Selection) {
  await profileRuntime.storage.session.closeDuoReenrol(active.profileId, active.epoch).catch((error: unknown) => {
    if (error instanceof ProfileSessionRefusedError && error.code === "PROFILE_DUO_REENROL_BUSY") {
      throw new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED", { busyCounts: profileRuntime.logout.busyCounts(active.profileId) });
    }
    throw error;
  });
  if (sessions.selection !== active) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
  profileRuntime.storage.assertCurrent(active.token);
}

async function drainForDeletion(active: Selection, commit: AccountDeletionCommit) {
  await active.runtime.drainForLogout(commit).catch((error: unknown) => {
    if (error instanceof ProfileSessionRefusedError && error.code === "PROFILE_LOGOUT_BLOCKED" && error.busyCounts !== undefined && error.busyCounts.writes > 0) {
      throw new ProfileSessionRefusedError("PROFILE_DELETION_SAVE_UNRESOLVED", {
        busyCounts: error.busyCounts, unreadableWriteRunId: error.unreadableWriteRunId,
      });
    }
    throw error;
  });
}

function revokeSelection(ctx: ProfileContext, active: Selection, attempt: AccountDeletionAttempt) {
  const { sessions, profileRuntime, clock } = ctx;
  const result = profileRuntime.storage.settlement.beginErasure(active.token, { at: clock.now().toISOString(), attempt });
  if (result.state !== "cancelling" || result.operationId !== attempt.operationId) throw new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED", {
    busyCounts: result.state === "signed-out" ? undefined : result.busyCounts,
  });
  sessions.pending = { sessionId: active.sessionId, operationId: result.operationId, profileId: active.profileId, epoch: active.epoch, runtime: active.runtime };
  sessions.selection = undefined;
}

function refuseDeletion<T>(step: () => T): T {
  try { return step(); }
  catch (cause) { throw new ProfileSessionRefusedError("PROFILE_ACCOUNT_DELETION_REFUSED", { cause }); }
}

function deletionRecorded(machine: ProfileContext["machine"]): boolean | "unknown" {
  try {
    const installation = machine.readInstallationContext();
    return installation !== undefined && accountDeletionRecorded(installation.workspace);
  } catch { return "unknown"; }
}

function answerRecordedFailure({ machine, publicFailure }: ProfileContext, c: Context, { error, attempted }: { error: unknown; attempted: boolean }) {
  if (!(error instanceof Error)) throw error;
  const recorded = deletionRecorded(machine) || attempted && "unknown";
  if (!recorded) throw error;
  const failure = publicFailure(error);
  return c.json(PublicProfileStateSchema.parse({ ...failure.body, deletionRecorded: recorded }), failure.status);
}

export function eraseHandler(ctx: ProfileContext) {
  const { sessions, machine, profileRuntime } = ctx;
  const endSession = async (c: Context) => {
    const deletion = DeleteProfileAccountRequestSchema.parse(await c.req.json());
    const active = checkErasure(ctx, c.req.raw);
    checkDeletion(active, deletion);
    const deletionOwner: { attempt?: AccountDeletionAttempt } = {};
    sessions.transitioning = true;
    try {
      refuseDeletion(() => assertMaintenanceCustodyAvailable("account-deletion"));
      refuseDeletion(() => machine.machine.assertProfileAccountDeletionArchiveClear(active.profileId, active.epoch));
      await closeReenrolment(ctx, active);
      refuseDeletion(assertAccountDeletionSupported);
      await drainForDeletion(active, assistant => {
        if (sessions.selection !== active) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
        deletionOwner.attempt = refuseDeletion(() => machine.machine.prepareProfileAccountDeletion(active.profileId, active.epoch, assistant));
        return deletionOwner.attempt.recordAssistant;
      });
      const attempt = deletionOwner.attempt;
      if (attempt === undefined) throw new Error("profile-account-deletion-intent-unproved");
      sessions.completedDraft = undefined;
      revokeSelection(ctx, active, attempt);
      const operation = sessions.pending;
      if (operation === undefined) throw new ProfileSessionRefusedError("PROFILE_LOGOUT_BLOCKED");
      await operation.runtime.detach();
      await profileRuntime.logout.awaitClosurePreparation(operation.profileId);
      const result = profileRuntime.storage.settlement.resumeLogout(operation.operationId);
      if (result.state !== "signed-out") {
        const unsettled = PublicProfileStateSchema.parse({ busyCounts: result.busyCounts, deletionRecorded: true, ...(result.state === "refused"
          ? { state: "refused", code: result.code } : { state: "cancelling", operationId: operation.operationId }) });
        return c.json(unsettled, waitStatus(unsettled));
      }
      sessions.pending = undefined;
      profileRuntime.storage.settlement.deleteLoggedOutAccount(operation.operationId, attempt);
      sessions.opening = undefined;

      return c.json(PublicProfileStateSchema.parse({ state: "signed-out", signUpRequired: machine.readProfileRegistry().profiles.length === 0 }));
    } catch (error) {
      return answerRecordedFailure(ctx, c, { error, attempted: deletionOwner.attempt !== undefined });
    } finally {
      deletionOwner.attempt?.release();
      sessions.transitioning = false;
    }
  };
  return endSession;
}
