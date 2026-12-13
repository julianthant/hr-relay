import type { SettingsRuntimeSnapshot } from "../runtime/settings/settings-runtime.js";
import type { SessionContext } from "./session-context.js";
import { type ProfileAuthoritySnapshot, ProfileAuthoritySnapshotSchema } from "../../models/profiles/profile.js";
import type { ProfileRefusal } from "./profile-session.js";
import { requireSession, refusal, storeFor, admittedProfile } from "./session-authority.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";

function settingsAuthority(snapshot: SettingsRuntimeSnapshot) {
  const active = snapshot.runtimeStatus.state === "current" ? snapshot.runtimeStatus.identity : snapshot.runtimeStatus.active;
  return {
    savedSettingsRevision: snapshot.record.revision, savedSettingsFingerprint: snapshot.record.settingsFingerprint,
    activeSettingsRevision: active.settingsRevision, activeSettingsFingerprint: active.settingsFingerprint, activeConfigFingerprint: active.configFingerprint,
  };
}

export async function readCurrentAuthority(ctx: SessionContext, token: string): Promise<{ readonly state: "available"; readonly snapshot: ProfileAuthoritySnapshot } | ProfileRefusal> {
  const session = requireSession(ctx, token);
  if ("state" in session) return session;
  if (ctx.input.account === undefined || ctx.input.settings === undefined) return refusal("PROFILE_AUTHORITY_UNAVAILABLE");
  const store = storeFor(ctx, session.profileId);
  const settings = settingsAuthority(ctx.input.settings.read());
  const protectedRevision = store.read().revision;
  const account = await ctx.input.account.readAuthority(admittedProfile(ctx, session.profileId));
  if (account.availability !== "available" || account.revision === null) return refusal("PROFILE_AUTHORITY_UNAVAILABLE");
  const current = requireSession(ctx, token);
  if ("state" in current) return current;
  if (canonicalJsonStringify(settings) !== canonicalJsonStringify(settingsAuthority(ctx.input.settings.read()))
    || protectedRevision !== storeFor(ctx, session.profileId).read().revision
    || !ctx.input.account.revalidateAuthority(account, admittedProfile(ctx, session.profileId))) return refusal("PROFILE_AUTHORITY_CHANGED");
  const final = requireSession(ctx, token);
  if ("state" in final) return final;
  if (canonicalJsonStringify(settings) !== canonicalJsonStringify(settingsAuthority(ctx.input.settings.read()))
    || protectedRevision !== storeFor(ctx, session.profileId).read().revision) return refusal("PROFILE_AUTHORITY_CHANGED");
  const snapshot = ProfileAuthoritySnapshotSchema.parse({
    profileId: session.profileId, profileSessionEpoch: session.epoch,
    accountRevision: account.revision, accountAttemptGeneration: account.attemptGeneration, accountAvailability: account.availability,
    ...settings,
    protectedSettingsRevision: protectedRevision,
  });
  ctx.authoritySnapshots.add(snapshot);
  return { state: "available", snapshot: Object.freeze(snapshot) };
}

export function prepareCurrentStorage(ctx: SessionContext, token: string): { readonly state: "available"; readonly profileId: string; readonly epoch: number } | ProfileRefusal {
  const current = requireSession(ctx, token);
  if ("state" in current) return current;
  storeFor(ctx, current.profileId, current.admission);
  return { state: "available", profileId: current.profileId, epoch: current.epoch };
}

export async function revalidateAuthority(ctx: SessionContext, token: string, captured: ProfileAuthoritySnapshot): Promise<{ readonly state: "available"; readonly snapshot: ProfileAuthoritySnapshot } | ProfileRefusal> {
  if (!ctx.authoritySnapshots.has(captured)) return refusal("PROFILE_AUTHORITY_CHANGED");
  const current = await readCurrentAuthority(ctx, token);
  if (current.state !== "available") return current;
  if (canonicalJsonStringify(current.snapshot) !== canonicalJsonStringify(captured)) return refusal("PROFILE_AUTHORITY_CHANGED");
  return current;
}
