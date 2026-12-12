import { type ProfileRegistryRow, type LogoutOperation, LogoutOperationSchema } from "../../models/profiles/profile.js";
import type { SessionContext } from "./session-context.js";
import type { ProfileLogoutResult, ProfileCancelling, ProfileRefusal } from "./profile-session.js";
import { refusal, quiescence, writeOperation, cancelling, requireSession, storeFor, openLogout, checkLoginPassword, readOperations, releaseOrdinary, releaseSettlement } from "./session-authority.js";
import { IsoInstantSchema } from "../../rules/identity/ids.js";
import { withProfileLock } from "./registry.js";
import { reenrolmentFor } from "./session-drafts.js";
import { randomUUID } from "node:crypto";
import { ProfileSessionRefusedError } from "./profile-errors.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { assertMaintenanceCustodyAvailable } from "../storage/maintenance/custody-availability.js";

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

export function logOut(ctx: SessionContext, token: string, inputFields: { readonly at: string }): { readonly state: "signed-out" } | ProfileLogoutResult | ProfileCancelling {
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
    storeFor(ctx, session.profileId, current.admission);
    if (ctx.input.prepareLogout === undefined) return refusal("PROFILE_LOGOUT_BLOCKED");
    const prepared = ctx.input.prepareLogout(session.profileId, current.admission);
    const existing = openLogout(ctx, session.profileId);
    const operation = existing ?? LogoutOperationSchema.parse({
      schemaVersion: 3,
      kind: "logout",
      operationId: randomUUID(),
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

export function confirmPendingLogoutLogin(ctx: SessionContext, fields: { email: string; password: string; at: string },
  expected: { operationId: string; profileId: string; epoch: number }): void {
  const at = IsoInstantSchema.parse(fields.at);
  ctx.admission.assertWritable();
  ctx.admission.lifetime.assertRuntimeAvailable();
  withProfileLock(ctx.machineRoot, () => {
    verifyLogoutLogin(ctx, fields, expected.profileId, at);
    const selected = ctx.registry.read();
    const row = selected.profiles.find(profile => profile.profileId === expected.profileId);
    if (selected.activeProfileId !== null || selected.sessionGeneration !== expected.epoch + 1 || row === undefined) {
      throw new ProfileSessionRefusedError("PROFILE_TRANSITION_BLOCKED");
    }
    const operations = readOperations(ctx).filter((op): op is LogoutOperation => op.kind === "logout" && op.profileId === expected.profileId
      && (op.phase !== "complete" || op.operationId === expected.operationId));
    const [operation] = operations;
    if (operation === undefined) {
      const receipt = ctx.input.completedLogout?.(expected.operationId);
      if (row.lifecycle !== "ready" || receipt?.profileId !== expected.profileId || receipt.epoch !== selected.sessionGeneration) {
        throw new ProfileSessionRefusedError("PROFILE_TRANSITION_BLOCKED");
      }
    } else if (operations.length !== 1 || operation.operationId !== expected.operationId || operation.sessionGeneration !== expected.epoch
      || operation.phase === "complete" || !logoutRowCanSettle(row, operation)) {
      throw new ProfileSessionRefusedError("PROFILE_TRANSITION_BLOCKED");
    }
    ctx.verifiers.clearFailures(expected.profileId);
  });
}

export function authorizeLogoutContinuation(ctx: SessionContext, fields: { readonly email: string; readonly password: string; readonly at: string }) {
  const at = IsoInstantSchema.parse(fields.at);
  ctx.admission.assertWritable();
  ctx.admission.lifetime.assertRuntimeAvailable();
  return withProfileLock(ctx.machineRoot, () => {
    const identified = ctx.verifiers.identify(fields.email);
    if (identified === "unknown") return refusal("PROFILE_SIGN_IN_REFUSED");
    if (!checkLoginPassword(ctx, identified.profileId, fields.password, at)) return refusal("PROFILE_SIGN_IN_REFUSED");
    const selection = ctx.registry.read();
    const row = selection.profiles.find(entry => entry.profileId === identified.profileId);
    const operations = readOperations(ctx).filter((entry): entry is LogoutOperation => entry.kind === "logout"
      && entry.profileId === identified.profileId && entry.phase !== "complete");
    const operation = operations[0];
    if (row === undefined || operations.length !== 1 || operation === undefined) return refusal("PROFILE_SESSION_STALE");
    const before = operation.settlement === undefined && selection.sessionGeneration === operation.sessionGeneration && selection.activeProfileId === row.profileId && row.lifecycle === "ready";
    const revoked = selection.sessionGeneration === operation.sessionGeneration + 1 && selection.activeProfileId === null
      && logoutRowCanSettle(row, operation);
    if (!before && !revoked) return refusal("PROFILE_SESSION_STALE");
    ctx.verifiers.clearFailures(row.profileId);
    const operationSnapshot = canonicalJsonStringify(operation), rowSnapshot = canonicalJsonStringify(row);
    const generation = ++ctx.logoutContinuationGeneration;
    return Object.freeze({ state: "authorized" as const, resume() {
      if (generation !== ctx.logoutContinuationGeneration) return refusal("PROFILE_SESSION_STALE");
      ctx.logoutContinuationGeneration++;
      ctx.admission.assertWritable();
      return withProfileLock(ctx.machineRoot, () => {
        const current = ctx.registry.read();
        const pending = readOperations(ctx).filter((entry): entry is LogoutOperation => entry.kind === "logout"
          && entry.profileId === row.profileId && entry.phase !== "complete");
        const currentRow = current.profiles.find(entry => entry.profileId === row.profileId);
        if (current.sessionGeneration !== selection.sessionGeneration || current.activeProfileId !== selection.activeProfileId
          || currentRow === undefined || canonicalJsonStringify(currentRow) !== rowSnapshot
          || pending.length !== 1 || canonicalJsonStringify(pending[0]) !== operationSnapshot) return refusal("PROFILE_SESSION_STALE");
        return continueLogout(ctx, operation);
      });
    } });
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

export function deleteLoggedOutAccount(ctx: SessionContext, operationId: string): void {
  ctx.admission.assertWritable();
  try { assertMaintenanceCustodyAvailable("account-deletion"); }
  catch (cause) { throw new ProfileSessionRefusedError("PROFILE_ACCOUNT_DELETION_REFUSED", { cause }); }
  const completed = ctx.input.completedLogout?.(operationId), document = ctx.registry.read();
  if (completed === undefined || document.activeProfileId !== null || document.sessionGeneration !== completed.epoch
    || ctx.storageAdmissions.has(completed.profileId) || ctx.sessions.size !== 0) throw new ProfileSessionRefusedError("PROFILE_SESSION_STALE");
  if (reenrolmentFor(ctx, completed.profileId) !== undefined) throw new ProfileSessionRefusedError("PROFILE_DUO_REENROL_OPEN");
  try { ctx.admission.machine.deleteProfileAccount(completed.profileId, completed.epoch); }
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

function verifyLogoutLogin(ctx: SessionContext, fields: { email: string; password: string }, profileId: string, at: ReturnType<typeof IsoInstantSchema.parse>): void {
  const identified = ctx.verifiers.identify(fields.email);
  if (identified !== "unknown" && identified.profileId !== profileId && checkLoginPassword(ctx, identified.profileId, fields.password, at)) {
    const busyCounts = ctx.input.activity?.busyCounts?.(profileId);
    if (busyCounts !== undefined) throw new ProfileSessionRefusedError("PROFILE_TRANSITION_BLOCKED", { busyCounts });
  }
  if (identified === "unknown" || identified.profileId !== profileId
    || !checkLoginPassword(ctx, profileId, fields.password, at)) throw new ProfileSessionRefusedError("PROFILE_SIGN_IN_REFUSED");
}
