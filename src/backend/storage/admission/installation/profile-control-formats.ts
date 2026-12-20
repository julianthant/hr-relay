import { ProfileVerifierRowSchema, StoppedRegistryV5Schema, StoppedRow } from "../../stopped-login-formats.js";
export { ProfileVerifierDocumentSchema, StoppedRegistryV5Schema } from "../../stopped-login-formats.js";
import { z } from "zod";
import { CredentialEraseInputSchema } from "../../../../models/config/credential-store.js";
import {
  DuoReenrolOperationSchema, LogoutOperationSchema, ProfileDatabaseBindingSchema, ProfileOnboardingCompletionSchema,
  ProfileOperationSchema, ProfileRegistryDocumentSchema, ProfileRegistryRowSchema, SignUpDuoAttemptSchema,
  SignUpOnboardingSchema, SignUpOperationSchema,
} from "../../../../models/profiles/profile.js";
import { profileInitials } from "../../../../models/profiles/profile-identity.js";
import {
  StoppedCredentialErasureHeadSchema as CredentialErasureHeadSchema, StoppedCredentialKeyWitnessSchema as CredentialKeyWitnessSchema,
  StoppedDuoContinuityRowSchema as DuoContinuityRowSchema,
} from "../../configuration/credential-conversion.js";
import { fail } from "./control-files.js";
import { SqliteCompanionSuffixSchema } from "../../../../models/storage/storage-status.js";

const ProfileErasureHeadSchema = z.lazy(() => z.strictObject({
  profileId: z.uuid(),
  originOperationId: z.uuid(),
  head: CredentialErasureHeadSchema,
  credentialKey: CredentialKeyWitnessSchema.optional()
}));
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
const StoppedProfileRegistryRowV4Schema = StoppedRow
  .required({ firstName: true, lastName: true, initials: true, timekeeperName: true, timekeeperInitials: true })
  .extend({ registration: ProfileRegistryRowSchema.shape.registration.omit({ workspace: true }).extend({
  onboardingCompletion: ProfileOnboardingCompletionSchema.extend({ touch: z.strictObject({ receiptDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    softwareInterceptionDisabled: z.literal(true), operatorConfirmedAt: ProfileOnboardingCompletionSchema.shape.finishedAt.optional() }).optional() }).optional() }) });
export const StoppedProfileRegistryDocumentV4Schema = ProfileRegistryDocumentSchema.extend({ schemaVersion: z.literal(4), profiles: z.array(StoppedProfileRegistryRowV4Schema) });
export type StoppedProfileRegistryDocumentV4 = z.infer<typeof StoppedProfileRegistryDocumentV4Schema>;
export const StoppedProfileRegistryDocumentV3Schema = ProfileRegistryDocumentSchema.extend({ schemaVersion: z.literal(3),
  profiles: z.array(StoppedProfileRegistryRowV4Schema.omit({ timekeeperInitials: true })) });
export type StoppedProfileRegistryDocumentV3 = z.infer<typeof StoppedProfileRegistryDocumentV3Schema>;
export const StoppedProfileRegistryDocumentSchema = z.union([StoppedProfileRegistryDocumentV3Schema.omit({ installationId: true, revision: true }).extend({ schemaVersion: z.literal(2) }), StoppedProfileRegistryDocumentV3Schema]);
export function seededTimekeeperInitials(prior: StoppedProfileRegistryDocumentV3): StoppedProfileRegistryDocumentV4 {
  return StoppedProfileRegistryDocumentV4Schema.parse({ ...prior, schemaVersion: 4,
    profiles: prior.profiles.map(row => ({ ...row, timekeeperInitials: profileInitials(row.timekeeperName) })) });
}
export function securityKeyOnlyRegistry(prior: StoppedProfileRegistryDocumentV4) {
  return StoppedRegistryV5Schema.parse({ ...prior, schemaVersion: 5, profiles: prior.profiles.map(({ registration: { onboardingCompletion, ...registration }, ...row }) => {
    if (onboardingCompletion === undefined) return { ...row, registration };
    const { touch: _touch, ...completion } = onboardingCompletion;
    return { ...row, registration: { ...registration, onboardingCompletion: completion } };
  }) });
}
const StoppedSignUpDuoAttemptSchema = SignUpDuoAttemptSchema.extend({ method: z.enum(["key", "touch"]),
  ceremony: z.strictObject({ credentialId: z.string().min(1), requestId: z.string().min(1),
    mechanism: z.enum(["fast-duo", "native-platform", "chromium-platform"]), softwareInterceptionDisabled: z.boolean() }).optional() });
const StoppedSetupSchema = SignUpOperationSchema.safeExtend({ emailKey: ProfileVerifierRowSchema.shape.emailKey.nullable(),
  relay: z.strictObject({ email: z.string().min(1).max(254), salt: ProfileVerifierRowSchema.shape.salt,
    passwordVerifier: ProfileVerifierRowSchema.shape.passwordVerifier }).optional() })
  .refine(operation => operation.emailKey === null ? operation.relay === undefined : !operation.workspace, "profile-setup-login-conflict");
export const StoppedOperationV5Schema = z.union([StoppedSetupSchema, LogoutOperationSchema, DuoReenrolOperationSchema]);
export const StoppedProfileOperationSchema = z.union([
  z.strictObject({ ...SignUpOperationSchema.shape, workspace: z.never().optional(), firstName: z.string().min(1), lastName: z.string().min(1), emailKey: ProfileVerifierRowSchema.shape.emailKey,
    onboarding: SignUpOnboardingSchema.extend({ attempts: z.array(StoppedSignUpDuoAttemptSchema) }).optional() }),
  LogoutOperationSchema,
  z.strictObject({ ...DuoReenrolOperationSchema.shape, draft: DuoReenrolOperationSchema.shape.draft.extend({ attempts: z.array(StoppedSignUpDuoAttemptSchema) }) })]);
const KeyFileSchema = z.strictObject({ device: z.number().int().nonnegative(), inode: z.number().int().nonnegative(),
  digest: z.string().regex(/^[0-9a-f]{64}$/u) });
const InitializationSchema = z.strictObject({ keyId: z.uuid(), keyDocumentDigest: KeyFileSchema.shape.digest.optional(),
  keyFile: KeyFileSchema.optional(), phase: z.enum(["admitted", "key-published", "document-published"]) });
const InitializationSourceSchema = KeyFileSchema.extend({ revision: z.number().int().safe().positive().max(Number.MAX_SAFE_INTEGER - 1) });
const PriorAttemptSchema = StoppedSignUpDuoAttemptSchema.omit({ failure: true }).extend({
  ceremony: StoppedSignUpDuoAttemptSchema.shape.ceremony.unwrap().extend({ mechanism: z.enum(["fast-duo", "native-platform"]) }).optional(),
});
const PriorSignUpSchema = StoppedProfileOperationSchema.options[0].omit({ credentials: true }).extend({
  schemaVersion: z.literal(1),
  credentialInitialization: z.discriminatedUnion("mode", [
    InitializationSchema.extend({ mode: z.literal("initial") }),
    InitializationSchema.extend({ mode: z.literal("proven-v2"), source: InitializationSourceSchema.extend({ schemaVersion: z.literal(2) }) }),
    InitializationSchema.extend({ mode: z.literal("replace-v3"), source: InitializationSourceSchema.extend({ schemaVersion: z.literal(3) }) }),
  ]).optional(),
  onboarding: SignUpOnboardingSchema.extend({ attempts: z.array(PriorAttemptSchema), duo: DuoContinuityRowSchema,
    abort: CredentialEraseInputSchema.optional() }).optional(),
});
export const LegacyInventoryOperationSchema = z.union([PriorSignUpSchema, StoppedProfileOperationSchema]);

function securityKeyOnlyAttempts(attempts: readonly z.infer<typeof StoppedSignUpDuoAttemptSchema>[], open: boolean) {
  if (open && attempts.some(row => row.method === "touch" && (row.state !== "closed" || row.ceremony !== undefined))) fail("security-key-upgrade-touch-attempt-in-flight");
  return attempts.flatMap(({ ceremony, ...row }) => row.method === "touch" ? []
    : [{ ...row, method: "key" as const, ...(ceremony === undefined ? {} : { ceremony: { credentialId: ceremony.credentialId, requestId: ceremony.requestId } }) }]);
}
export function securityKeyOnlyOperation(operation: z.infer<typeof StoppedProfileOperationSchema>) {
  if (operation.kind === "logout") return operation;
  if (operation.kind === "sign-up") return StoppedOperationV5Schema.parse(operation.onboarding === undefined ? operation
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
