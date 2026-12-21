import { z } from "zod";
import { IsoInstantSchema } from "../../rules/identity/ids.js";
import { ProfileDisplayNameSchema, ProfileIdentitySchema } from "./profile-identity.js";

export const NameSchema = z.string().min(1).max(64).refine((value) => value === value.trim(), "profile name may not be whitespace-padded");

export const ProfileIdSchema = z.uuid();
export const ProfileOnboardingCompletionSchema = z.strictObject({
  loginFree: z.literal(true).optional(),
  generation: z.number().int().safe().positive(), finishId: z.uuid(), finishedAt: IsoInstantSchema,
  key: z.strictObject({ receiptDigest: z.string().regex(/^[0-9a-f]{64}$/u), confirmation: z.enum(["operator", "portal-accepted", "exact-credential-request"]) }),
});

export const ProfileRegistryRowSchema = z.strictObject({
  profileId: ProfileIdSchema,
  registration: z.strictObject({ workspace: z.literal(true).optional(), operationId: z.uuid(), commandId: z.uuid(), writeId: z.uuid(), credentialRevision: z.number().int().positive(),
    onboardingCompletion: ProfileOnboardingCompletionSchema.optional() }),
  relayEmail: z.string().min(1).max(254).optional(),
  firstName: NameSchema.optional(),
  lastName: NameSchema.optional(),
  initials: ProfileIdentitySchema.shape.initials.optional(),
  timekeeperName: ProfileDisplayNameSchema.optional(),
  timekeeperInitials: ProfileIdentitySchema.shape.initials.optional(),
  createdAt: IsoInstantSchema,
  lastSignedInAt: IsoInstantSchema,
  credentialState: z.enum(["saved", "wiped"]),
  duoState: z.enum(["not-set-up", "pending", "ready"]),
  lifecycle: z.enum(["ready", "cancelling"]),
  migratedFromLegacy: z.literal(true).optional(),
});
export type ProfileRegistryRow = z.infer<typeof ProfileRegistryRowSchema>;

export const ProfileRegistryDocumentSchema = z.strictObject({
  schemaVersion: z.literal(5),
  installationId: z.uuid(),
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  profiles: z.array(ProfileRegistryRowSchema.refine(row => row.registration.workspace
    ? row.registration.onboardingCompletion === undefined && row.registration.credentialRevision === 1
      && row.relayEmail === undefined && row.migratedFromLegacy === undefined && row.firstName === undefined
      && row.lastName === undefined && row.initials === undefined && row.duoState !== "pending"
    : row.firstName !== undefined && row.lastName !== undefined && row.initials !== undefined
      && row.timekeeperName !== undefined && row.timekeeperInitials !== undefined, "profile-registration-invalid")),
  sessionGeneration: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  activeProfileId: ProfileIdSchema.nullable(),
  retiredFirstDuo: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
});
export type ProfileRegistryDocument = z.infer<typeof ProfileRegistryDocumentSchema>;

export function readyPeople(profiles: readonly ProfileRegistryRow[]): readonly ProfileRegistryRow[] {
  return profiles.filter(row => row.lifecycle === "ready" && (row.registration.workspace || row.registration.onboardingCompletion !== undefined));
}

const ProfileSelectionChangeReasonSchema = z.enum([
  "profile-activated", "profile-sign-in-refused", "profile-logout-requested", "profile-logout-continuation",
  "profile-registry-published", "profile-incomplete-reclassified", "profile-authority-restored", "profile-startup-held",
]);
export type ProfileSelectionChangeReason = z.infer<typeof ProfileSelectionChangeReasonSchema>;
export const PROFILE_SELECTION_CHANGE_CALLERS = Object.freeze({
  "profile-activated": "src/backend/profiles/profile-session.ts:activate",
  "profile-sign-in-refused": "src/backend/profiles/profile-session.ts:admitSignedIn",
  "profile-logout-requested": "src/backend/profiles/profile-session.ts:logOut",
  "profile-logout-continuation": "src/backend/profiles/profile-session.ts:continueLogout",
  "profile-registry-published": "src/backend/storage/admission/admission.ts:publishProfileRegistry",
  "profile-incomplete-reclassified": "src/backend/storage/admission/installation.ts:prepareIncompleteProfileDraft",
  "profile-authority-restored": "src/backend/storage/admission/installation.ts:settleAuthorityRestore",
  "profile-startup-held": "src/backend/app/composition/storage-compose.ts:initializeRegisteredPersonStores",
} as const);
export const ProfileSelectionChangeSchema = z.strictObject({
  reason: ProfileSelectionChangeReasonSchema,
  caller: z.enum(Object.values(PROFILE_SELECTION_CHANGE_CALLERS)),
  oldGeneration: ProfileRegistryDocumentSchema.shape.sessionGeneration,
  newGeneration: ProfileRegistryDocumentSchema.shape.sessionGeneration,
}).refine(value => value.caller === PROFILE_SELECTION_CHANGE_CALLERS[value.reason]
  && value.newGeneration >= value.oldGeneration, "profile-selection-change-invalid");

export function advanceProfileRegistryDocument(current: ProfileRegistryDocument,
  patch: Partial<Omit<ProfileRegistryDocument, "schemaVersion" | "installationId" | "revision">>): ProfileRegistryDocument {
  const { retiredFirstDuo, ...prior } = current;
  const retained = retiredFirstDuo !== undefined && (patch.sessionGeneration ?? current.sessionGeneration) === current.sessionGeneration
    && (patch.activeProfileId === undefined || patch.activeProfileId === current.activeProfileId) ? { retiredFirstDuo } : {};
  return ProfileRegistryDocumentSchema.parse({ ...prior, ...retained, ...patch, schemaVersion: current.schemaVersion, installationId: current.installationId, revision: current.revision + 1 });
}

export const ProfileAuthoritySnapshotSchema = z.strictObject({
  profileId: ProfileIdSchema,
  profileSessionEpoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  accountRevision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  accountAttemptGeneration: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  accountAvailability: z.literal("available"),
  savedSettingsRevision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  savedSettingsFingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
  activeSettingsRevision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  activeSettingsFingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
  activeConfigFingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
  protectedSettingsRevision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export type ProfileAuthoritySnapshot = z.infer<typeof ProfileAuthoritySnapshotSchema>;
export const ProfileDatabaseBindingSchema = z.strictObject({ installationId: z.uuid(), profileId: ProfileIdSchema });
export type ProfileDatabaseBinding = z.infer<typeof ProfileDatabaseBindingSchema>;
const ProfileVerifierRowSchema = z.strictObject({
  profileId: ProfileIdSchema,
  emailKey: z.string().regex(/^[0-9a-f]{64}$/u),
  salt: z.string().regex(/^[0-9a-f]{32}$/u),
  passwordVerifier: z.string().regex(/^[0-9a-f]{64}$/u),
  consecutiveFailures: z.number().int().nonnegative(),
  lockedUntilMs: z.number().int().nonnegative().optional(),
});

export const ProfileVerifierDocumentSchema = z.strictObject({
  schemaVersion: z.literal(1),
  profiles: z.array(ProfileVerifierRowSchema),
});
