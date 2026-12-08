import { z } from "zod";
import {
  DuoReenrolOperationSchema, LogoutOperationSchema, ProfileDatabaseBindingSchema, ProfileOnboardingCompletionSchema,
  ProfileOperationSchema, ProfileRegistryDocumentSchema, ProfileRegistryRowSchema, SignUpDuoAttemptSchema,
  SignUpOnboardingSchema, SignUpOperationSchema, type ProfileOperation, type ProfileRegistryDocument,
} from "../../../../models/profiles/profile.js";
import { profileInitials } from "../../../../models/profiles/profile-identity.js";
import {
  StoppedCredentialErasureHeadSchema as CredentialErasureHeadSchema, StoppedCredentialKeyWitnessSchema as CredentialKeyWitnessSchema,
  StoppedDuoContinuityRowSchema as DuoContinuityRowSchema,
} from "../../configuration/credential-conversion.js";
import { fail } from "./control-files.js";
import { SqliteCompanionSuffixSchema } from "../../../../models/storage/storage-status.js";

export const ProfileErasureHeadSchema = z.lazy(() => z.strictObject({ profileId: z.uuid(), originOperationId: z.uuid(), head: CredentialErasureHeadSchema, credentialKey: CredentialKeyWitnessSchema.optional() }));
const PriorRestoreFileBindingSchema = z.strictObject({ dev: z.number().int().nonnegative(), ino: z.number().int().nonnegative(),
  byteSize: z.number().int().nonnegative(), sha256: z.string().regex(/^[0-9a-f]{64}$/u) });
const CompletedRestoreCustodySchema = z.strictObject({ operationId: z.uuid(), profile: ProfileDatabaseBindingSchema,
  sourceGeneration: z.number().int().nonnegative(), outcome: z.enum(["unchanged", "replaced"]),
  suspect: z.strictObject({ relativePath: z.string().min(1), file: PriorRestoreFileBindingSchema }),
  companions: z.array(z.strictObject({ suffix: SqliteCompanionSuffixSchema, file: PriorRestoreFileBindingSchema })).max(2)
    .refine(rows => new Set(rows.map(row => row.suffix)).size === rows.length),
});
export type CompletedRestoreCustody = z.infer<typeof CompletedRestoreCustodySchema>;
const PriorProfileContinuitySchema = z.strictObject({ schemaVersion: z.literal(1), installationId: z.uuid(),
  digest: z.string().regex(/^[0-9a-f]{64}$/u), device: z.number().int().nonnegative(), inode: z.number().int().nonnegative(), generation: z.number().int().nonnegative(), erasures: z.array(ProfileErasureHeadSchema).max(10_000), operations: z.array(z.strictObject({ operationId: z.uuid(), digest: z.string().regex(/^[0-9a-f]{64}$/u), device: z.number().int().nonnegative(), inode: z.number().int().nonnegative() })) });

const StoppedPriorProfileContinuitySchema = z.discriminatedUnion("schemaVersion", [PriorProfileContinuitySchema,
  PriorProfileContinuitySchema.extend({ schemaVersion: z.literal(2), duo: z.array(DuoContinuityRowSchema).max(10_000) })]);
const StoppedCurrentProfileContinuitySchema = PriorProfileContinuitySchema.extend({ schemaVersion: z.literal(3), duo: z.array(DuoContinuityRowSchema).max(10_000),
  completedRestores: z.array(CompletedRestoreCustodySchema).max(10_000).refine(rows => new Set(rows.map(row => row.operationId)).size === rows.length) })
  .refine(value => value.completedRestores.every(row => row.profile.installationId === value.installationId));
const StoppedProfileRegistryRowV4Schema = ProfileRegistryRowSchema.omit({ relayEmail: true }).extend({ registration: ProfileRegistryRowSchema.shape.registration.extend({
  onboardingCompletion: ProfileOnboardingCompletionSchema.extend({ touch: z.strictObject({ receiptDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    softwareInterceptionDisabled: z.literal(true), operatorConfirmedAt: ProfileOnboardingCompletionSchema.shape.finishedAt.optional() }).optional() }).optional() }) });
export const StoppedProfileRegistryDocumentV4Schema = ProfileRegistryDocumentSchema.extend({ schemaVersion: z.literal(4), profiles: z.array(StoppedProfileRegistryRowV4Schema) });
export type StoppedProfileRegistryDocumentV4 = z.infer<typeof StoppedProfileRegistryDocumentV4Schema>;
export const StoppedProfileRegistryDocumentV3Schema = ProfileRegistryDocumentSchema.extend({ schemaVersion: z.literal(3),
  profiles: z.array(StoppedProfileRegistryRowV4Schema.omit({ timekeeperInitials: true })) });
export type StoppedProfileRegistryDocumentV3 = z.infer<typeof StoppedProfileRegistryDocumentV3Schema>;
export const StoppedProfileRegistryDocumentSchema = z.union([StoppedProfileRegistryDocumentV3Schema.omit({ installationId: true, revision: true }).extend({ schemaVersion: z.literal(2) }), StoppedProfileRegistryDocumentV3Schema]);
/** The version 4 registry for a version 3 one: each row's timekeeper initials are seeded from its timekeeper name and nothing else changes. */
export function seededTimekeeperInitials(prior: StoppedProfileRegistryDocumentV3): StoppedProfileRegistryDocumentV4 {
  return StoppedProfileRegistryDocumentV4Schema.parse({ ...prior, schemaVersion: 4,
    profiles: prior.profiles.map(row => ({ ...row, timekeeperInitials: profileInitials(row.timekeeperName) })) });
}
/** The version 5 registry for a version 4 one: each onboarding completion loses its retired `touch` receipt and nothing else changes. */
export function securityKeyOnlyRegistry(prior: StoppedProfileRegistryDocumentV4): ProfileRegistryDocument {
  return ProfileRegistryDocumentSchema.parse({ ...prior, schemaVersion: 5, profiles: prior.profiles.map(({ registration: { onboardingCompletion, ...registration }, ...row }) => {
    if (onboardingCompletion === undefined) return { ...row, registration };
    const { touch: _touch, ...completion } = onboardingCompletion;
    return { ...row, registration: { ...registration, onboardingCompletion: completion } };
  }) });
}
const StoppedSignUpDuoAttemptSchema = SignUpDuoAttemptSchema.extend({ method: z.enum(["key", "touch"]),
  ceremony: z.strictObject({ credentialId: z.string().min(1), requestId: z.string().min(1),
    mechanism: z.enum(["fast-duo", "native-platform", "chromium-platform"]), softwareInterceptionDisabled: z.boolean() }).optional() });
export const StoppedProfileOperationSchema = z.union([
  SignUpOperationSchema.extend({ onboarding: SignUpOnboardingSchema.extend({ attempts: z.array(StoppedSignUpDuoAttemptSchema) }).optional() }),
  LogoutOperationSchema,
  z.strictObject({ ...DuoReenrolOperationSchema.shape, draft: DuoReenrolOperationSchema.shape.draft.extend({ attempts: z.array(StoppedSignUpDuoAttemptSchema) }) })]);
/** Keeps the security-key attempts without their retired ceremony fields; an open operation still holding a live `touch` attempt refuses. */
function securityKeyOnlyAttempts(attempts: readonly z.infer<typeof StoppedSignUpDuoAttemptSchema>[], open: boolean) {
  if (open && attempts.some(row => row.method === "touch" && (row.state !== "closed" || row.ceremony !== undefined))) fail("security-key-upgrade-touch-attempt-in-flight");
  return attempts.flatMap(({ ceremony, ...row }) => row.method === "touch" ? []
    : [{ ...row, method: "key" as const, ...(ceremony === undefined ? {} : { ceremony: { credentialId: ceremony.credentialId, requestId: ceremony.requestId } }) }]);
}
export function securityKeyOnlyOperation(operation: z.infer<typeof StoppedProfileOperationSchema>): ProfileOperation {
  if (operation.kind === "logout") return operation;
  if (operation.kind === "sign-up") return ProfileOperationSchema.parse(operation.onboarding === undefined ? operation
    : { ...operation, onboarding: { ...operation.onboarding, attempts: securityKeyOnlyAttempts(operation.onboarding.attempts, operation.onboarding.abort === undefined) } });
  if (operation.commit !== undefined && operation.draft.attempts.some(row => row.method === "touch")) fail("security-key-upgrade-touch-attempt-in-flight");
  return ProfileOperationSchema.parse({ ...operation, draft: { ...operation.draft, attempts: securityKeyOnlyAttempts(operation.draft.attempts, operation.abort === undefined) } });
}
export const StoppedLogicalProfileContinuitySchema = z.strictObject({ schemaVersion: z.literal(4), installationId: z.uuid(),
  digest: z.string().regex(/^[0-9a-f]{64}$/u), revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  generation: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  operations: z.array(z.strictObject({ operationId: z.uuid(), digest: z.string().regex(/^[0-9a-f]{64}$/u) })),
  erasures: z.array(ProfileErasureHeadSchema).max(10_000), duo: z.array(DuoContinuityRowSchema).max(10_000),
  completedRestores: z.array(CompletedRestoreCustodySchema).max(10_000).refine(rows => new Set(rows.map(row => row.operationId)).size === rows.length) })
  .refine(value => value.completedRestores.every(row => row.profile.installationId === value.installationId));
const StoppedCanonicalProfileContinuitySchema = z.strictObject({ schemaVersion: z.literal(5), installationId: z.uuid(),
  digest: z.string().regex(/^[0-9a-f]{64}$/u), revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  generation: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  operations: z.array(z.strictObject({ operationId: z.uuid(), digest: z.string().regex(/^[0-9a-f]{64}$/u) })),
  completedRestores: z.array(CompletedRestoreCustodySchema).max(10_000).refine(rows => new Set(rows.map(row => row.operationId)).size === rows.length) })
  .refine(value => value.completedRestores.every(row => row.profile.installationId === value.installationId));
export const StoppedRestoreProfileContinuitySchema = z.strictObject({ ...StoppedCanonicalProfileContinuitySchema.shape, schemaVersion: z.literal(6) })
  .refine(value => value.completedRestores.every(row => row.profile.installationId === value.installationId));
export const StoppedProfileContinuitySchema = z.union([StoppedPriorProfileContinuitySchema, StoppedCurrentProfileContinuitySchema, StoppedLogicalProfileContinuitySchema, StoppedCanonicalProfileContinuitySchema, StoppedRestoreProfileContinuitySchema]);
export const ProfileContinuitySchema = z.strictObject({ schemaVersion: z.literal(7),
  installationId: StoppedCanonicalProfileContinuitySchema.shape.installationId, digest: StoppedCanonicalProfileContinuitySchema.shape.digest,
  revision: StoppedCanonicalProfileContinuitySchema.shape.revision, generation: StoppedCanonicalProfileContinuitySchema.shape.generation,
  operations: StoppedCanonicalProfileContinuitySchema.shape.operations });
