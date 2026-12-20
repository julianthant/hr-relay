import type { SessionContext } from "./session-context.js";
import { type ProfileRegistryRow, type SignUpOperation, type ProfileDetailsChange, profileDetailsPatch } from "../../models/profiles/profile.js";
import {
  writeOperation, type SignIn, storeFor, releaseOrdinary, admittedProfile, readOperations, refusal,
  deleteOperation, requireSession, checkLoginPassword, openLogout, cancelling, accountOf,
} from "./session-authority.js";
import { restoreInterruptedLogin, type RelayLogin, type RelayLoginChange, changeRelayLogin, RelayLoginOutcomeUnknownError } from "./login-change.js";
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

type LoginChangeResult = { readonly state: "changed"; readonly durability?: "unconfirmed"; readonly failure?: unknown } | { readonly state: "unknown"; readonly failure: unknown } | ProfileRefusal;

function loginFreeRegistration(row: ProfileRegistryRow): boolean {
  return row.registration.workspace === true || row.registration.onboardingCompletion?.loginFree === true;
}

function upgradeEmail(ctx: SessionContext, row: ProfileRegistryRow, signIn?: SignIn): string | undefined {
  const store = storeFor(ctx, row.profileId);
  const hasVerifier = ctx.verifiers.has(row.profileId), login = signIn?.login;
  if (loginFreeRegistration(row)) {
    if (hasVerifier || row.relayEmail !== undefined || row.migratedFromLegacy || login !== undefined) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
    store.read();
    return undefined;
  }
  if (!hasVerifier) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
  if (row.relayEmail === undefined && signIn?.login !== undefined) restoreInterruptedLogin(ctx.verifiers, store, { profileId: row.profileId, proved: signIn.login, at: signIn.at });
  const record = store.read();
  if (row.relayEmail !== undefined) return login?.email ?? row.relayEmail;
  return verifiedEmail(ctx, row, record, signIn);
}

function recordLogin(ctx: SessionContext, row: ProfileRegistryRow, signIn?: SignIn): boolean {
  const relayEmail = upgradeEmail(ctx, row, signIn);
  if (signIn !== undefined) {
    if (relayEmail !== undefined) ctx.verifiers.clearFailures(row.profileId);
    ctx.registry.update(row.profileId, { ...(relayEmail === undefined ? {} : { relayEmail }), lastSignedInAt: signIn.at, lifecycle: "ready" });
  } else if (row.relayEmail === undefined && relayEmail !== undefined) ctx.registry.update(row.profileId, { relayEmail });
  return relayEmail !== undefined;
}

function activate(ctx: SessionContext, profileId: string) {
  const epoch = ctx.registry.advanceSession(profileId, "profile-activated");
  ctx.sessions.clear();
  releaseOrdinary(ctx, profileId);
  const currentAdmission = admittedProfile(ctx, profileId);
  currentAdmission.assertWritable();
  return { profileId, epoch, admission: currentAdmission };
}

export function admitSignedIn(ctx: SessionContext, profileId: string, signIn?: SignIn): ActiveProfileSession {
  ctx.admission.assertWritable();
  ctx.admission.lifetime.assertRuntimeAvailable();
  const selection = ctx.registry.read(), selected = selection.activeProfileId;
  if (selected !== null && selected !== profileId) throw new Error("profile-session-not-current");
  const row = selection.profiles.find(entry => entry.profileId === profileId);
  if (row === undefined) throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
  try {
    const active = activate(ctx, profileId);
    if (signIn !== undefined) {
      const leftover = reenrolmentFor(ctx, profileId);
      if (leftover?.abort !== undefined && leftover.commit === undefined) discardDuoReenrol(ctx, leftover);
    }
    const hasRelayLogin = recordLogin(ctx, row, signIn);
    const token = randomUUID();
    ctx.sessions.set(token, { ...active, hasRelayLogin });
    return { state: "active", token, epoch: active.epoch, profileId };
  } catch (error) {
    ctx.sessions.clear();
    try {
      ctx.registry.advanceSession(selected, "profile-sign-in-refused");
      if (!hasUnprovedSourceClosure(error)) releaseOrdinary(ctx, profileId);
    } catch (cleanup) { throw new AggregateError([error, cleanup], "profile sign-in and selection closure failed", { cause: cleanup }); }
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

function admitExistingProfile(ctx: SessionContext, row: ProfileRegistryRow, at: ReturnType<typeof IsoInstantSchema.parse>,
  login?: RelayLogin): ActiveProfileSession | ProfileRefusal | ProfileCancelling {
  if (!settlePublishedRegistration(ctx, row)) return refusal("PROFILE_TRANSITION_BLOCKED");
  const selection = ctx.registry.read();
  if (selection.activeProfileId !== null && selection.activeProfileId !== row.profileId) return refusal("PROFILE_TRANSITION_BLOCKED");
  const closure = ctx.input.sessionChange?.(row.profileId);
  if (closure !== undefined && closure.state !== "closed") return closure;
  ctx.admission.assertWritable();
  if (ctx.registry.read().profiles.some((entry) => entry.profileId !== row.profileId && entry.lifecycle === "cancelling")) {
    return refusal("PROFILE_TRANSITION_BLOCKED");
  }
  if (readOperations(ctx).some((entry) => entry.kind === "logout" && entry.profileId !== row.profileId && entry.phase !== "complete")) {
    return refusal("PROFILE_TRANSITION_BLOCKED");
  }
  try { return admitSignedIn(ctx, row.profileId, { at, login }); }
  catch (error) {
    if (error instanceof ProfileSessionRefusedError && error.code === "PROFILE_AUTHORITY_UNAVAILABLE" && !hasUnprovedSourceClosure(error)) return refusal(error.code);
    throw error;
  }
}

function changeLogin(ctx: SessionContext, token: string, fields: { readonly currentPassword: string; readonly change: RelayLoginChange; readonly at: string }): LoginChangeResult {
  const at = IsoInstantSchema.parse(fields.at);
  ctx.admission.assertWritable();
  ctx.admission.lifetime.assertRuntimeAvailable();
  const initial = requireSession(ctx, token);
  if ("state" in initial) return initial;
  let settled: LoginChangeResult | undefined;
  try { return withProfileLock(ctx.machineRoot, () => (settled = changeLoginLocked(ctx, token, fields, at))); }
  catch (error) {
    if (hasUnprovedSourceClosure(error)) ctx.admission.retainSourceClosure(error);
    if (settled === undefined || settled.state === "refused") throw error;
    return { ...settled, failure: settled.failure === undefined ? error : new AggregateError([settled.failure, error], "profile login change and its lock release failed") };
  }
}

function changeLoginLocked(ctx: SessionContext, token: string, fields: { readonly currentPassword: string; readonly change: RelayLoginChange }, at: string): LoginChangeResult {
  const session = requireSession(ctx, token);
  if ("state" in session) return session;
  if (readOperations(ctx).some(operation => operation.kind === "sign-up")) return refusal("PROFILE_TRANSITION_BLOCKED");
  const row = ctx.registry.read().profiles.find(entry => entry.profileId === session.profileId);
  if (row?.relayEmail === undefined) return refusal("PROFILE_AUTHORITY_UNAVAILABLE");
  let outcome: ReturnType<typeof changeRelayLogin>;
  try { outcome = changeRelayLogin(ctx.verifiers, row.profileId, row.relayEmail, { ...fields, at }); }
  catch (error) {
    if (hasUnprovedSourceClosure(error) || !(error instanceof RelayLoginOutcomeUnknownError)) throw error;
    return { state: "unknown", failure: error };
  }
  if (outcome.kind === "refused") return refusal(outcome.code);
  return publishLoginChange(ctx, row, fields.change, outcome);
}

export function signIn(ctx: SessionContext, fields: { readonly email: string; readonly password: string; readonly at: string }, mountedToken?: string, reportSwitchBusy = false): ActiveProfileSession | ProfileRefusal | ProfileCancelling {
  const at = IsoInstantSchema.parse(fields.at);
  ctx.admission.assertWritable();
  ctx.admission.lifetime.assertRuntimeAvailable();
  return withProfileLock(ctx.machineRoot, () => {
    const identified = ctx.verifiers.identify(fields.email);
    if (identified === "unknown") return refusal("PROFILE_SIGN_IN_REFUSED");
    const mounted = mountedToken === undefined ? undefined : requireSession(ctx, mountedToken);
    if (mounted !== undefined && "state" in mounted) return refusal("PROFILE_SIGN_IN_REFUSED");
    const row = ctx.registry.read().profiles.find((entry) => entry.profileId === identified.profileId);
    if (row === undefined) return refusal("PROFILE_SIGN_IN_REFUSED");
    if (mounted !== undefined && identified.profileId !== mounted.profileId) {
      return refuseSwitch(ctx, mounted.profileId, row.profileId, { reportSwitchBusy, password: fields.password, at });
    }
    if (row.registration.onboardingCompletion === undefined) return refusal("PROFILE_TRANSITION_BLOCKED");
    const pending = openLogout(ctx, row.profileId);
    if (row.lifecycle === "cancelling" || pending !== undefined) return cancelling(pending?.operationId);
    if (!checkLoginPassword(ctx, row.profileId, fields.password, at)) return refusal("PROFILE_SIGN_IN_REFUSED");
    if (mounted !== undefined && mountedToken !== undefined) {
      refreshMountedLogin(ctx, row, fields.email);
      return { state: "active" as const, profileId: mounted.profileId, epoch: mounted.epoch, token: mountedToken };
    }
    return admitExistingProfile(ctx, row, at, { email: fields.email, password: fields.password });
  });
}

function admitWithoutPassword(ctx: SessionContext, row: ProfileRegistryRow, at: SignIn["at"]) {
  if (row.registration.onboardingCompletion === undefined && !row.registration.workspace) return refusal("PROFILE_TRANSITION_BLOCKED");
  const pending = openLogout(ctx, row.profileId);
  if (row.lifecycle === "cancelling" || pending !== undefined) return cancelling(pending?.operationId);
  return admitExistingProfile(ctx, row, at);
}

function createWorkspace(ctx: SessionContext, at: ReturnType<typeof IsoInstantSchema.parse>) {
  const pending = readOperations(ctx).filter(entry => entry.kind !== "logout" || entry.phase !== "complete");
  const [prior] = pending;
  if (ctx.registry.read().activeProfileId !== null || pending.length > 1 || prior !== undefined && (prior.kind !== "sign-up" || !prior.workspace)) {
    return refusal("PROFILE_TRANSITION_BLOCKED");
  }
  let operation = prior ?? ctx.admission.machine.beginProfileSignUp({
    workspace: true, emailKey: null, createdAt: at, commandFingerprint: randomBytes(32).toString("hex"),
  });
  if (operation.phase === "applying") {
    ctx.registry.ensureRoot(operation.profileId);
    const profile = admittedProfile(ctx, operation.profileId), initial = initialDocument();
    initializeCanonicalCredentials(ctx.admission, profile, operation, { revision: initial.record.revision, value: initial });
    operation = { ...operation, credentials: { ...operation.credentials, phase: "ready", protectedRevision: initial.record.revision } };
    writeOperation(ctx, operation);
  }
  return admitSignedIn(ctx, settleSignUp(ctx, operation));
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
    return row === undefined ? refusal("PROFILE_AUTHORITY_UNAVAILABLE") : admitWithoutPassword(ctx, row, at);
  });
}

export function resumeSignedInProfile(ctx: SessionContext, fields: { readonly at: string; readonly expected?: Readonly<{ installationId: string; profileId: string; epoch: number }> }): ActiveProfileSession | ProfileRefusal | ProfileCancelling {
  const at = IsoInstantSchema.parse(fields.at);
  ctx.admission.assertWritable();
  ctx.admission.lifetime.assertRuntimeAvailable();
  return withProfileLock(ctx.machineRoot, () => {
    const selection = ctx.registry.read(), row = selection.profiles.find(entry => entry.profileId === selection.activeProfileId);
    if (fields.expected !== undefined && (selection.installationId !== fields.expected.installationId
      || selection.activeProfileId !== fields.expected.profileId || selection.sessionGeneration !== fields.expected.epoch)) return refusal("PROFILE_SIGN_IN_REFUSED");
    return row === undefined ? refusal("PROFILE_SIGN_IN_REFUSED") : admitWithoutPassword(ctx, row, at);
  });
}

export function changePassword(ctx: SessionContext, token: string, fields: { readonly currentPassword: string; readonly newPassword: string; readonly at: string }) {
  return changeLogin(ctx, token, { currentPassword: fields.currentPassword, change: { kind: "password", password: fields.newPassword }, at: fields.at });
}

export function changeUsername(ctx: SessionContext, token: string, fields: { readonly currentPassword: string; readonly newUsername: string; readonly at: string }) {
  return changeLogin(ctx, token, { currentPassword: fields.currentPassword, change: { kind: "username", email: fields.newUsername }, at: fields.at });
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

function verifiedEmail(ctx: SessionContext, row: ProfileRegistryRow, record: ReturnType<ReturnType<typeof storeFor>["read"]>, signIn?: SignIn): string {
  const email = record.entries.ucpathUserId?.value, password = record.entries.ucpathPassword?.value;
  if (email !== undefined && password !== undefined) {
    if (signIn?.login === undefined) {
      const owner = ctx.verifiers.identify(email);
      if (owner !== "unknown" && owner.profileId === row.profileId && ctx.verifiers.passwordMatches(row.profileId, password)) return email;
    } else if (email === signIn.login.email && password === signIn.login.password) return email;
  }
  throw new ProfileSessionRefusedError("PROFILE_AUTHORITY_UNAVAILABLE");
}

function publishLoginChange(ctx: SessionContext, row: ProfileRegistryRow, change: RelayLoginChange, outcome: Exclude<ReturnType<typeof changeRelayLogin>, { kind: "refused" }>): LoginChangeResult {
  const changed = outcome.kind === "unconfirmed"
    ? { state: "changed" as const, durability: "unconfirmed" as const, failure: outcome.failure } : { state: "changed" as const };
  if (outcome.kind === "unconfirmed" && hasUnprovedSourceClosure(outcome.failure)) {
    ctx.admission.retainSourceClosure(outcome.failure);
    return changed;
  }
  if (change.kind === "username") {
    try { ctx.registry.update(row.profileId, { relayEmail: change.email }); }
    catch (error) {
      if (hasUnprovedSourceClosure(error)) ctx.admission.retainSourceClosure(error);
      return { ...changed, failure: outcome.kind === "unconfirmed"
        ? new AggregateError([outcome.failure, error], "profile login and display update unconfirmed") : error };
    }
  }
  return changed;
}

function refuseSwitch(ctx: SessionContext, mountedId: string, profileId: string, { reportSwitchBusy, password, at }: { reportSwitchBusy: boolean; password: string; at: SignIn["at"] }): ProfileRefusal {
  if (reportSwitchBusy && checkLoginPassword(ctx, profileId, password, at)) {
    const closure = ctx.input.sessionChange?.(mountedId);
    if (closure?.state === "refused" && closure.busyCounts !== undefined) return closure;
  }
  return refusal("PROFILE_SIGN_IN_REFUSED");
}

function refreshMountedLogin(ctx: SessionContext, row: ProfileRegistryRow, email: string): void {
  if (row.relayEmail !== email) ctx.registry.update(row.profileId, { relayEmail: email });
  ctx.verifiers.clearFailures(row.profileId);
}
