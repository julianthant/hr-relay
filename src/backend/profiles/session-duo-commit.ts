import type { SessionContext } from "./session-context.js";
import { createDuoCredentialStore, DuoCredentialError } from "../storage/configuration/duo-credential-store.js";
import { admittedProfile, retainOnboardingBrowserFailure, writeOperation, deleteOperation, readOperations } from "./session-authority.js";
import { systemClock } from "../../rules/time/clock.js";
import { assertProvedDuoMethods, type DuoReenrolOperation } from "../../models/profiles/profile.js";
import { withProfileLock } from "./registry.js";
import { ProfileSessionRefusedError } from "./profile-errors.js";
import { IsoInstantSchema } from "../../rules/identity/ids.js";
import type { DuoReenrolCommitIntent } from "../../models/config/duo-credential-store.js";
import { reenrolDraft, registeredReenrol, universityRevision } from "./session-drafts.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { hasUnprovedSourceClosure } from "../storage/source-closure.js";

export function duoStore(ctx: SessionContext, profileId: string) { return createDuoCredentialStore(admittedProfile(ctx, profileId), ctx.input.clock ?? systemClock); }

export async function abandonDuoReenrol(ctx: SessionContext, operationId: string, authorize: () => DuoReenrolOperation): Promise<void> {
  withProfileLock(ctx.machineRoot, () => {
    const operation = authorize();
    if (operation.commit !== undefined || ctx.commitHolds.has(operation.profileId)) throw new ProfileSessionRefusedError("PROFILE_DUO_REENROL_UNCERTAIN");
    try { ctx.onboarding.beginTransition(operationId); }
    catch (error) {
      if (error instanceof ProfileSessionRefusedError && error.code === "PROFILE_DUO_REENROL_BUSY") {
        throw new ProfileSessionRefusedError("PROFILE_DUO_REENROL_BUSY", { busyCounts: ctx.input.activity?.busyCounts?.(operation.profileId) });
      }
      throw error;
    }
  });
  try { await ctx.onboarding.drain(operationId).catch(retainOnboardingBrowserFailure); }
  finally { ctx.onboarding.endTransition(operationId); }
  withProfileLock(ctx.machineRoot, () => discardDuoReenrol(ctx, authorize()));
}

export function abortDuoReenrol(ctx: SessionContext, operation: DuoReenrolOperation): DuoReenrolOperation {
  if (operation.commit !== undefined || ctx.commitHolds.has(operation.profileId)) throw new ProfileSessionRefusedError("PROFILE_DUO_REENROL_UNCERTAIN");
  ctx.onboarding.assertAbortable(operation.operationId);
  if (operation.abort !== undefined) return operation;
  const aborted = { ...operation, abort: { abortedAt: IsoInstantSchema.parse((ctx.input.clock ?? systemClock).now().toISOString()) } };
  writeOperation(ctx, aborted);
  return aborted;
}

export function discardDuoReenrol(ctx: SessionContext, operation: DuoReenrolOperation): void {
  const aborted = abortDuoReenrol(ctx, operation);
  duoStore(ctx, aborted.profileId).discardDraft(aborted.draft.accountId);
  deleteOperation(ctx, aborted.operationId);
}

export function prepareDuoReenrolCommit(ctx: SessionContext, operation: DuoReenrolOperation): DuoReenrolCommitIntent {
  const draft = reenrolDraft(operation);
  ctx.onboarding.verifyProved(draft);
  const receipt = draft.attempts.findLast(entry => entry.generation === draft.generation);
  const proved = receipt?.ceremony === undefined ? [] : [receipt.ceremony.credentialId];
  let intent: DuoReenrolCommitIntent;
  try { intent = duoStore(ctx, operation.profileId).prepareReenrolCommit(draft.accountId); }
  catch (error) {
    if (error instanceof DuoCredentialError && error.code === "DUO_CREDENTIAL_CONFLICT") throw new ProfileSessionRefusedError("PROFILE_DUO_REENROL_REFUSED", { cause: error });
    throw error;
  }
  if (canonicalJsonStringify([...intent.stagedIds].sort()) !== canonicalJsonStringify([...proved].sort())) throw new ProfileSessionRefusedError("PROFILE_DUO_REENROL_REFUSED");
  return intent;
}

export function publishDuoCommit(ctx: SessionContext, operation: DuoReenrolOperation, intent: DuoReenrolCommitIntent): void {
  const { profileId, operationId, first } = operation;
  if (first) {
    assertProvedDuoMethods(operation.draft);
    const registry = ctx.registry.read(), row = registry.profiles.find(entry => entry.profileId === profileId);
    if (!row?.registration.workspace || registry.activeProfileId !== profileId || registry.sessionGeneration !== first.epoch
      || first.protectedRevision !== universityRevision(ctx, profileId) || intent.retireIds.length || intent.stagedIds.length !== 1
      || intent.stagedIds[0] !== operation.draft.attempts.at(-1)?.ceremony?.credentialId) throw new ProfileSessionRefusedError("PROFILE_DUO_REENROL_UNCERTAIN");
    duoStore(ctx, profileId).commitReenrol(intent);
    if (row.duoState === "not-set-up") ctx.registry.update(profileId, { duoState: "ready" });
  } else duoStore(ctx, profileId).commitReenrol(intent);
  deleteOperation(ctx, operationId);
}

export function reconcileDuoReenrolCommit(ctx: SessionContext, { profileId, operationId, intent, failure }: {
  profileId: string;
  operationId: string;
  intent: DuoReenrolCommitIntent;
  failure: unknown;
}): never {
  let released: boolean;
  try {
    released = reconcilePublication(ctx, profileId, operationId, intent);
  } catch (cause) {
    if (hasUnprovedSourceClosure(cause)) ctx.admission.retainSourceClosure(cause);
    throw new ProfileSessionRefusedError("PROFILE_DUO_REENROL_UNCERTAIN", { cause: new AggregateError([failure, cause], "duo-reenrol-commit-reconciliation-unproved") });
  }
  if (released) ctx.commitHolds.delete(profileId);
  throw new ProfileSessionRefusedError("PROFILE_DUO_REENROL_UNCERTAIN", { cause: failure });
}

export function reconcileDuoReenrolCommits(ctx: SessionContext): readonly Readonly<{ profileId: string; error: ProfileSessionRefusedError }>[] {
  ctx.admission.assertWritable();
  ctx.admission.checks.assertExclusive();
  if (ctx.sessions.size !== 0) throw new ProfileSessionRefusedError("PROFILE_TRANSITION_BLOCKED");
  const unproved: { profileId: string; error: ProfileSessionRefusedError }[] = [];
  for (const operation of readOperations(ctx)) {
    if (operation.kind !== "duo-reenrol" || operation.commit === undefined) continue;
    const intent = operation.commit;
    try {
      withProfileLock(ctx.machineRoot, () => {
        const store = duoStore(ctx, registeredReenrol(ctx, operation.operationId).profileId), state = store.inspectReenrolCommit(intent);
        if (state.head === "unprovable" || state.record === "unprovable") throw new ProfileSessionRefusedError("PROFILE_DUO_REENROL_UNCERTAIN");
        publishDuoCommit(ctx, operation, intent);
      });
    } catch (cause) {
      if (hasUnprovedSourceClosure(cause)) throw cause;
      unproved.push({ profileId: operation.profileId, error: cause instanceof ProfileSessionRefusedError && cause.code === "PROFILE_DUO_REENROL_UNCERTAIN" ? cause
        : new ProfileSessionRefusedError("PROFILE_DUO_REENROL_UNCERTAIN", { cause }) });
    }
  }
  return unproved;
}

function registrationPublished(ctx: SessionContext, profileId: string, intent: DuoReenrolCommitIntent) {
  return !intent.first || ctx.registry.read().profiles.some(row => row.profileId === profileId && row.registration.workspace && row.duoState === "ready");
}

function reconcilePublication(ctx: SessionContext, profileId: string, operationId: string, intent: DuoReenrolCommitIntent): boolean {
  const recorded = readOperations(ctx).find(entry => entry.operationId === operationId);
  const store = duoStore(ctx, profileId), state = store.inspectReenrolCommit(intent);
  const published = recorded?.kind === "duo-reenrol" && recorded.commit !== undefined && canonicalJsonStringify(recorded.commit) === canonicalJsonStringify(intent);
  if (recorded?.kind === "duo-reenrol" && recorded.commit === undefined && state.head === "not-applied" && state.record === "not-applied") return true;
  else if (published && state.record !== "unprovable" && state.head !== "unprovable") {
    publishDuoCommit(ctx, recorded, intent);
    return true;
  } else if (recorded === undefined && state.head === "applied" && state.record === "applied") {
    return registrationPublished(ctx, profileId, intent);
  }
  return false;
}
