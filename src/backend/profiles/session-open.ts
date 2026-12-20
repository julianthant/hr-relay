import type { SessionContext } from "./session-context.js";
import { type ProfileRegistryRow, type SignUpOperation, type ProfileDetailsChange, profileDetailsPatch } from "../../models/profiles/profile.js";
import { writeOperation, storeFor, releaseOrdinary, admittedProfile, readOperations, refusal, deleteOperation, requireSession, openLogout, cancelling, accountOf } from "./session-authority.js";
import { ProfileSessionRefusedError } from "./profile-errors.js";
import type { ActiveProfileSession, ProfileRefusal, ProfileCancelling } from "./profile-session.js";
import { initialDocument } from "../storage/configuration/credential-store.js";
import { initializeCanonicalCredentials } from "../storage/configuration/canonical-credential-store.js";
import { settleSignUp, reenrolmentFor, assertPublishedFinish } from "./session-drafts.js";
import { discardDuoReenrol } from "./session-duo-commit.js";
import { randomBytes, randomUUID } from "node:crypto";
import { hasUnprovedSourceClosure } from "../storage/source-closure.js";
import { IsoInstantSchema } from "../../rules/identity/ids.js";
import { withProfileLock } from "./registry.js";
import { multiplePeopleRefusal, type ProfileAccount } from "../../models/profiles/public-profile.js";

function activate(ctx: SessionContext, profileId: string) {
  const epoch = ctx.registry.advanceSession(profileId, "profile-activated");
  ctx.sessions.clear();
  releaseOrdinary(ctx, profileId);
  const currentAdmission = admittedProfile(ctx, profileId);
  currentAdmission.assertWritable();
  return { profileId, epoch, admission: currentAdmission };
}

export function activatePerson(ctx: SessionContext, profileId: string): ActiveProfileSession {
  ctx.admission.assertWritable();
  ctx.admission.lifetime.assertRuntimeAvailable();
  const selection = ctx.registry.read(), selected = selection.activeProfileId;
  if (selected !== null && selected !== profileId) throw new Error("profile-session-not-current");
  const row = selection.profiles.find(entry => entry.profileId === profileId);
  if (row?.lifecycle !== "ready" || row.credentialState !== "saved" || (row.registration.onboardingCompletion === undefined && !row.registration.workspace)) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
  try {
    const active = activate(ctx, profileId);
    storeFor(ctx, profileId).read();
    const leftover = reenrolmentFor(ctx, profileId);
    if (leftover?.abort !== undefined && leftover.commit === undefined) discardDuoReenrol(ctx, leftover);
    const token = randomUUID();
    ctx.sessions.set(token, active);
    return { state: "active", token, epoch: active.epoch, profileId };
  } catch (error) {
    ctx.sessions.clear();
    try {
      ctx.registry.advanceSession(selected, "profile-activation-refused");
      if (!hasUnprovedSourceClosure(error)) releaseOrdinary(ctx, profileId);
    } catch (cleanup) { throw new AggregateError([error, cleanup], "profile activation and selection closure failed", { cause: cleanup }); }
    throw error;
  }
}

function settlePublishedRegistration(ctx: SessionContext, row: ProfileRegistryRow): boolean {
  const pending = readOperations(ctx).filter((entry): entry is SignUpOperation => entry.kind === "sign-up");
  const [operation] = pending;
  if (operation === undefined) return true;
  if (pending.length !== 1 || operation.profileId !== row.profileId) return false;
  if (operation.workspace) settleSignUp(ctx, operation);
  else {
    assertPublishedFinish(operation, row.registration);
    releaseOrdinary(ctx, row.profileId);
    deleteOperation(ctx, operation.operationId);
  }
  return true;
}

function admitExistingProfile(ctx: SessionContext, row: ProfileRegistryRow): ActiveProfileSession | ProfileRefusal | ProfileCancelling {
  const selection = ctx.registry.read();
  if (selection.activeProfileId !== null && selection.activeProfileId !== row.profileId) return refusal("PROFILE_TRANSITION_BLOCKED");
  if (row.credentialState !== "saved") return refusal("PROFILE_AUTHORITY_UNAVAILABLE");
  if (!settlePublishedRegistration(ctx, row)) return refusal("PROFILE_TRANSITION_BLOCKED");
  const closure = ctx.input.sessionChange?.(row.profileId);
  if (closure !== undefined && closure.state !== "closed") return closure;
  ctx.admission.assertWritable();
  if (ctx.registry.read().profiles.some((entry) => entry.profileId !== row.profileId && entry.lifecycle === "cancelling")) {
    return refusal("PROFILE_TRANSITION_BLOCKED");
  }
  if (readOperations(ctx).some((entry) => entry.kind === "logout" && entry.profileId !== row.profileId && entry.phase !== "complete")) {
    return refusal("PROFILE_TRANSITION_BLOCKED");
  }
  try { return activatePerson(ctx, row.profileId); }
  catch (error) {
    if (error instanceof ProfileSessionRefusedError && error.code === "PROFILE_AUTHORITY_UNAVAILABLE" && !hasUnprovedSourceClosure(error)) return refusal(error.code);
    throw error;
  }
}

function admitReadyPerson(ctx: SessionContext, row: ProfileRegistryRow) {
  if (row.registration.onboardingCompletion === undefined && !row.registration.workspace) return refusal("PROFILE_TRANSITION_BLOCKED");
  const pending = openLogout(ctx, row.profileId);
  if (row.lifecycle === "cancelling" || pending !== undefined) return cancelling(pending?.operationId);
  return admitExistingProfile(ctx, row);
}

function createWorkspace(ctx: SessionContext, at: ReturnType<typeof IsoInstantSchema.parse>) {
  const pending = readOperations(ctx).filter(entry => entry.kind !== "logout" || entry.phase !== "complete");
  const [prior] = pending;
  if (ctx.registry.read().activeProfileId !== null || pending.length > 1 || prior !== undefined && (prior.kind !== "sign-up" || !prior.workspace)) {
    return refusal("PROFILE_TRANSITION_BLOCKED");
  }
  let operation = prior ?? ctx.admission.machine.beginProfileSignUp({
    workspace: true, createdAt: at, commandFingerprint: randomBytes(32).toString("hex"),
  });
  if (operation.phase === "applying") {
    ctx.registry.ensureRoot(operation.profileId);
    const profile = admittedProfile(ctx, operation.profileId), initial = initialDocument();
    initializeCanonicalCredentials(ctx.admission, profile, operation, { revision: initial.record.revision, value: initial });
    operation = { ...operation, credentials: { ...operation.credentials, phase: "ready", protectedRevision: initial.record.revision } };
    writeOperation(ctx, operation);
  }
  return activatePerson(ctx, settleSignUp(ctx, operation));
}

export function openInstallationPerson(ctx: SessionContext, fields: { readonly at: string; readonly createWorkspace?: boolean }): ActiveProfileSession | ProfileRefusal | ProfileCancelling {
  const at = IsoInstantSchema.parse(fields.at);
  ctx.admission.assertWritable();
  ctx.admission.lifetime.assertRuntimeAvailable();
  return withProfileLock(ctx.machineRoot, () => {
    const { profiles } = ctx.registry.read(), severalPeople = multiplePeopleRefusal(profiles);
    if (severalPeople !== undefined) return severalPeople;
    if (profiles.length > 1) return refusal("PROFILE_TRANSITION_BLOCKED");
    const row = profiles.at(0);
    if (row === undefined && fields.createWorkspace) return createWorkspace(ctx, at);
    return row === undefined ? refusal("PROFILE_AUTHORITY_UNAVAILABLE") : admitReadyPerson(ctx, row);
  });
}

export function changeDetails(ctx: SessionContext, token: string, change: ProfileDetailsChange): { readonly state: "changed"; readonly account: ProfileAccount } | ProfileRefusal {
  ctx.admission.assertWritable();
  ctx.admission.lifetime.assertRuntimeAvailable();
  const checked = profileDetailsPatch(change);
  if ("refused" in checked) return refusal(checked.refused);
  return withProfileLock(ctx.machineRoot, () => {
    const session = requireSession(ctx, token);
    if ("state" in session) return session;
    const row = ctx.registry.read().profiles.find(entry => entry.profileId === session.profileId);
    if (row === undefined) return refusal("PROFILE_AUTHORITY_UNAVAILABLE");
    if (row.registration.workspace && (change.name !== undefined || change.initials !== undefined)) return refusal("PROFILE_DISPLAY_NAME_REFUSED");
    const account = accountOf(ctx, { ...row, ...checked.patch });
    ctx.registry.update(session.profileId, checked.patch);
    return { state: "changed", account };
  });
}
