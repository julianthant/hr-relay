import { z } from "zod";
import { ProfileOnboardingCompletionSchema, ProfileRegistryDocumentSchema, ProfileRegistryRowSchema, readyPeople } from "../../models/profiles/profile.js";

export const ProfileVerifierRowSchema = z.strictObject({
  profileId: z.uuid(),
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

export const StoppedRow = ProfileRegistryRowSchema.extend({ lastSignedInAt: ProfileRegistryRowSchema.shape.createdAt });
export const StoppedRegistryV5Schema = ProfileRegistryDocumentSchema.omit({ retiredFirstDuo: true }).extend({ schemaVersion: z.literal(5),
  profiles: z.array(z.strictObject({
    profileId: StoppedRow.shape.profileId,
    registration: ProfileRegistryRowSchema.shape.registration.extend({
      onboardingCompletion: ProfileOnboardingCompletionSchema.extend({ loginFree: z.literal(true).optional() }).optional(),
    }),
    relayEmail: z.string().min(1).max(254).optional(),
    firstName: StoppedRow.shape.firstName,
    lastName: StoppedRow.shape.lastName,
    initials: StoppedRow.shape.initials,
    timekeeperName: StoppedRow.shape.timekeeperName,
    timekeeperInitials: StoppedRow.shape.timekeeperInitials,
    createdAt: StoppedRow.shape.createdAt,
    lastSignedInAt: StoppedRow.shape.lastSignedInAt,
    credentialState: StoppedRow.shape.credentialState,
    duoState: StoppedRow.shape.duoState,
    lifecycle: StoppedRow.shape.lifecycle,
    migratedFromLegacy: StoppedRow.shape.migratedFromLegacy,
  })) });

export function registryWithoutLogin(prior: z.infer<typeof StoppedRegistryV5Schema>) {
  return ProfileRegistryDocumentSchema.parse({ ...prior, schemaVersion: 6,
    profiles: prior.profiles.map(({ relayEmail: _email, lastSignedInAt: _at, registration, ...row }) => {
      if (!registration.onboardingCompletion) return { ...row, registration };
      const { loginFree: _flag, ...onboardingCompletion } = registration.onboardingCompletion;
      return { ...row, registration: { ...registration, onboardingCompletion } };
    }) });
}

export function assertLoginMembership(document: z.infer<typeof StoppedRegistryV5Schema>, verifiers: z.infer<typeof ProfileVerifierDocumentSchema>) {
  const next = registryWithoutLogin(document);
  const count = readyPeople(document.profiles).length;
  if (count > 1) throw new Error(`runtime-control: profile-multiple-people: ${count}`);
  const ids = new Set(document.profiles.map(row => row.profileId));
  const owners = new Set(verifiers.profiles.map(row => row.profileId));
  if (ids.size !== document.profiles.length || document.activeProfileId !== null && !ids.has(document.activeProfileId)
    || owners.size !== verifiers.profiles.length || verifiers.profiles.some(row => !ids.has(row.profileId))
    || new Set(verifiers.profiles.map(row => row.emailKey)).size !== verifiers.profiles.length
    || document.profiles.some(row => row.registration.workspace || row.registration.onboardingCompletion?.loginFree
      ? row.relayEmail !== undefined || row.migratedFromLegacy || owners.has(row.profileId)
      : !owners.has(row.profileId))) throw new Error("runtime-control: profile-control-upgrade-verifier-membership");
  return next;
}
