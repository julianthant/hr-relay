import { type ProfileRegistryRow, type LogoutOperation, LogoutOperationSchema } from "../../models/profiles/profile.js";
import type { SessionContext } from "./session-context.js";
import type { ProfileLogoutResult, ProfileCancelling, ProfileRefusal } from "./profile-session.js";
import { refusal, quiescence, writeOperation, cancelling, requireSession, storeFor, openLogout, readOperations, releaseOrdinary, releaseSettlement } from "./session-authority.js";
import { IsoInstantSchema } from "../../rules/identity/ids.js";
import { withProfileLock } from "./registry.js";
import { reenrolmentFor } from "./session-drafts.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ProfileSessionRefusedError } from "./profile-errors.js";
import { assertMaintenanceCustodyAvailable } from "../storage/maintenance/custody-availability.js";
import { assertAccountDeletionIntentResolved } from "../storage/maintenance/account-deletion.js";
import type { AccountDeletionAttempt } from "../storage/maintenance/interrupted-account-deletion.js";

export function assertErasureSettled(ctx: SessionContext): void {
  const installation = ctx.admission.readInstallationContext();
  if (installation === undefined) return;
  try { assertAccountDeletionIntentResolved(join(installation.workspace, ".tracker", "control", "account-deletion.json")); }
  catch (cause) { throw new ProfileSessionRefusedError("PROFILE_ACCOUNT_DELETION_REFUSED", { cause }); }
}

function logoutRowCanSettle(row: ProfileRegistryRow | undefined, operation: LogoutOperation): boolean {
  return row?.lifecycle === "cancelling" || row?.lifecycle === "ready"
    && (operation.settlement === undefined || operation.settlement.phase === "done");
}

function continueLogout(ctx: SessionContext, operation: LogoutOperation): { readonly state: "signed-out" } | ProfileLogoutResult | ProfileCancelling {
  ctx.admission.assertWritable();
  const profileId = operation.profileId, selection = ctx.registry.read();
  const row = selection.profiles.find(row => row.profileId === profileId);
  const before = operation.settlement === undefined && selection.sessionGeneration === operation.sessionGeneration && selection.activeProfileId === profileId && row?.lifecycle === "ready";
  const revoked = selection.sessionGeneration === operation.sessionGeneration + 1 && selection.activeProfileId === null
    && logoutRowCanSettle(row, operation);
  if (!before && !revoked) return refusal("PROFILE_TRANSITION_BLOCKED", operation.operationId);
  if (before) ctx.registry.advanceSession(null, "profile-logout-continuation");
  if (row?.lifecycle !== "cancelling" && operation.settlement?.phase !== "done") ctx.registry.update(profileId, { lifecycle: "cancelling" });
  return drainContinuation(ctx, operation);
}

export function beginErasure(ctx: SessionContext, token: string, inputFields: {
  readonly at: string; readonly attempt?: AccountDeletionAttempt;
}): { readonly state: "signed-out" } | ProfileLogoutResult | ProfileCancelling {
  const at = IsoInstantSchema.parse(inputFields.at);
  ctx.admission.assertLive();
  ctx.admission.lifetime.assertRuntimeAvailable();
  const session = requireSession(ctx, token);
  if ("state" in session) return session;
  return withProfileLock(ctx.machineRoot, () => {
    const current = requireSession(ctx, token);
    if ("state" in current) return current;
    if (current.epoch === Number.MAX_SAFE_INTEGER) return refusal("PROFILE_TRANSITION_BLOCKED");
    if (reenrolmentFor(ctx, session.profileId) !== undefined) return refusal("PROFILE_DUO_REENROL_OPEN");
    if (inputFields.attempt !== undefined && openLogout(ctx, session.profileId) !== undefined) return refusal("PROFILE_TRANSITION_BLOCKED");
    storeFor(ctx, session.profileId, current.admission);
    if (ctx.input.prepareLogout === undefined) return refusal("PROFILE_LOGOUT_BLOCKED");
    const prepared = ctx.input.prepareLogout(session.profileId, current.admission);
    const existing = inputFields.attempt === undefined ? openLogout(ctx, session.profileId) : undefined;
    const operation = existing ?? LogoutOperationSchema.parse({
      schemaVersion: 3,
      kind: "logout",
      operationId: inputFields.attempt?.operationId ?? randomUUID(),
      profileId: session.profileId,
      sessionGeneration: current.epoch,
      source: prepared.source,
      at,
      phase: "admitted",
    });
    if (existing === undefined) {
      try { writeOperation(ctx, operation); }
      catch (error) { prepared.intentFailed(error); }
    }
    ctx.registry.advanceSession(null, "profile-logout-requested");
    for (const [held, value] of ctx.sessions) {
      if (value.profileId === session.profileId) ctx.sessions.delete(held);
    }
    ctx.registry.update(session.profileId, { lifecycle: "cancelling" });
    return continueLogout(ctx, operation);
  });
}

export function resumeLogout(ctx: SessionContext, operationId: string): { readonly state: "signed-out" } | ProfileLogoutResult | ProfileCancelling {
  ctx.admission.assertWritable();
  return withProfileLock(ctx.machineRoot, () => {
    const operation = readOperations(ctx).find((entry): entry is LogoutOperation => entry.kind === "logout" && entry.operationId === operationId);
    if (operation === undefined) {
      const completed = ctx.input.completedLogout?.(operationId), document = ctx.registry.read();
      if (completed === undefined || document.activeProfileId !== null || document.sessionGeneration !== completed.epoch
        || document.profiles.find(profile => profile.profileId === completed.profileId)?.lifecycle !== "ready") return refusal("PROFILE_SESSION_STALE");
      releaseOrdinary(ctx, completed.profileId); releaseSettlement(ctx, completed.profileId); ctx.storageAdmissions.delete(completed.profileId);
      return { state: "signed-out" };
    }
    if (operation.phase === "complete") return refusal("PROFILE_SESSION_STALE");
    return continueLogout(ctx, operation);
  });
}

export function deleteLoggedOutAccount(ctx: SessionContext, operationId: string, attempt?: AccountDeletionAttempt): void {
  ctx.admission.assertWritable();
  try { assertMaintenanceCustodyAvailable("account-deletion"); }
  catch (cause) { throw new ProfileSessionRefusedError("PROFILE_ACCOUNT_DELETION_REFUSED", { cause }); }
  const completed = ctx.input.completedLogout?.(operationId), document = ctx.registry.read();
  if (attempt !== undefined && attempt.operationId !== operationId || completed === undefined
    || document.activeProfileId !== null || document.sessionGeneration !== completed.epoch
    || ctx.storageAdmissions.has(completed.profileId) || ctx.sessions.size !== 0) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
  if (reenrolmentFor(ctx, completed.profileId) !== undefined) throw new ProfileSessionRefusedError("PROFILE_DUO_REENROL_OPEN");
  try { ctx.admission.machine.deleteProfileAccount(completed.profileId, completed.epoch, attempt); }
  catch (cause) { throw new ProfileSessionRefusedError("PROFILE_ACCOUNT_DELETION_REFUSED", { cause }); }
}

export function logoutOperations(ctx: SessionContext): readonly { readonly operationId: string; readonly profileId: string; readonly phase: string }[] {
  return readOperations(ctx).filter((operation): operation is LogoutOperation => operation.kind === "logout").map((operation) => ({
    operationId: operation.operationId,
    profileId: operation.profileId,
    phase: operation.phase,
  }));
}

function drainContinuation(ctx: SessionContext, operation: LogoutOperation): ProfileCancelling | ProfileRefusal {
  const profileId = operation.profileId;
  ctx.input.prepareLogoutContinuation?.(operation);
  const closure = quiescence(ctx, profileId);
  if (closure !== "idle") {
    const busyCounts = closure === "busy" ? ctx.input.activity?.busyCounts?.(profileId) : undefined;
    if (closure === "busy") ctx.input.activity?.requestCancellation?.(profileId);
    if (operation.settlement === undefined) writeOperation(ctx, { ...operation, phase: closure === "busy" ? "cancelling" : "incomplete" });
    return cancelling(operation.operationId, busyCounts);
  }
  if (ctx.input.prepareLogoutContinuation !== undefined) return cancelling(operation.operationId);
  return refusal("PROFILE_LOGOUT_BLOCKED", operation.operationId);
}
