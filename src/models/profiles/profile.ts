import { CanonicalCrashRecoveryRequestSchema } from "../run/worker.js";
import { FileIdentitySchema } from "../storage/file-identity.js";
import { z } from "zod";
import { IsoInstantSchema } from "../../rules/identity/ids.js";
import { ProfileDisplayNameSchema, profileInitials } from "./profile-identity.js";
import { DuoReenrolCommitIntentSchema, FirstDuoBindingSchema } from "../config/duo-credential-store.js";
import { NameSchema, ProfileRegistryRowSchema, type ProfileRegistryRow } from "./profile-registry.js";
import { SignUpOnboardingSchema, SignUpDuoAttemptSchema, type SignUpDuoAttempt } from "./profile-duo.js";
export {
  ProfileIdSchema,
  ProfileOnboardingCompletionSchema,
  ProfileRegistryRowSchema,
  type ProfileRegistryRow,
  ProfileRegistryDocumentSchema,
  type ProfileRegistryDocument,
  readyPeople,
  type ProfileSelectionChangeReason,
  PROFILE_SELECTION_CHANGE_CALLERS,
  ProfileSelectionChangeSchema,
  advanceProfileRegistryDocument,
  ProfileAuthoritySnapshotSchema,
  type ProfileAuthoritySnapshot,
  ProfileDatabaseBindingSchema,
  type ProfileDatabaseBinding,
  ProfileVerifierDocumentSchema,
} from "./profile-registry.js";
export {
  ProfileOnboardingDuoFailureSchema,
  type ProfileOnboardingDuoFailure,
  DuoDiagnosticExceptionTypeSchema,
  DuoPortalDiagnosticCodeSchema,
  DuoDiagnosticOperationSchema,
  DUO_SCREENS,
  DuoScreenSchema,
  DuoFrameOriginSchema,
  COPY_DUO_FRAME_LIMIT,
  type CopyDuoScreen,
  CopyDuoScreensSchema,
  ProfileOnboardingDuoEventSchema,
  type ProfileOnboardingDuoEvent,
  SignUpDuoAttemptSchema,
  SignUpOnboardingSchema,
  type SignUpDuoAttempt,
} from "./profile-duo.js";
export class ProfileNameValidationError extends Error {
  constructor() {
    super("profile name refused");
    this.name = "ProfileNameValidationError";
  }
}

function nameInitialRefused(name: string): boolean {
  const raw = [...name][0];
  const characters = [...name.normalize("NFC")];
  const letter = characters[0];
  return raw === undefined || letter === undefined || !/^[A-Za-z]$/u.test(raw) || !/^[A-Za-z]$/u.test(letter)
    || (characters[1] !== undefined && /\p{M}/u.test(characters[1]));
}

function profileNameProblem(firstName: string, lastName: string): ProfileNameValidationError | undefined {
  const first = NameSchema.safeParse(firstName);
  const last = NameSchema.safeParse(lastName);
  if (!first.success || !last.success || nameInitialRefused(first.data) || nameInitialRefused(last.data)) return new ProfileNameValidationError();
  const timekeeperName = `${first.data} ${last.data}`;
  if (!ProfileDisplayNameSchema.safeParse(timekeeperName).success) return new ProfileNameValidationError();
  return undefined;
}

export function isProfileName(firstName: string, lastName: string): boolean {
  return profileNameProblem(firstName, lastName) === undefined;
}

export function deriveProfileNames(firstName: string, lastName: string): {
  readonly firstName: string;
  readonly lastName: string;
  readonly initials: string;
  readonly timekeeperName: string;
  readonly timekeeperInitials: string;
} {
  const problem = profileNameProblem(firstName, lastName);
  if (problem !== undefined) throw problem;
  const timekeeperName = `${firstName} ${lastName}`;
  const initials = profileInitials(timekeeperName);
  return { firstName, lastName, initials, timekeeperName, timekeeperInitials: initials };
}

export const ProfileInitialsSchema = z.string().regex(/^[A-Z]{1,8}$/u);
export const ProfileTimekeeperNameSchema = ProfileDisplayNameSchema
  .refine(value => value.split(/\s+/u).every(word => /^[A-Za-z]/u.test(word)), "timekeeper name words must start with a letter");

export type ProfileDetailsChange = {
  readonly name?: { readonly firstName: string; readonly lastName: string };
  readonly initials?: string;
  readonly timekeeperName?: string;
  readonly timekeeperInitials?: string;
};
export type ProfileDetailsPatch = Partial<Pick<ProfileRegistryRow, "firstName" | "lastName" | "initials" | "timekeeperName" | "timekeeperInitials">>;
export type ProfileDetailsRefusalCode = "PROFILE_DISPLAY_NAME_REFUSED" | "PROFILE_INITIALS_REFUSED" | "PROFILE_NAME_REFUSED";

export function profileDetailsPatch(change: ProfileDetailsChange): { readonly patch: ProfileDetailsPatch } | { readonly refused: ProfileDetailsRefusalCode } {
  if (change.name !== undefined && !isProfileName(change.name.firstName, change.name.lastName)) return { refused: "PROFILE_DISPLAY_NAME_REFUSED" };
  if (change.initials !== undefined && !ProfileInitialsSchema.safeParse(change.initials).success) return { refused: "PROFILE_INITIALS_REFUSED" };
  if (change.timekeeperName !== undefined && !ProfileTimekeeperNameSchema.safeParse(change.timekeeperName).success) return { refused: "PROFILE_NAME_REFUSED" };
  if (change.timekeeperInitials !== undefined && !ProfileInitialsSchema.safeParse(change.timekeeperInitials).success) return { refused: "PROFILE_INITIALS_REFUSED" };
  return { patch: { ...(change.name === undefined ? {} : { firstName: change.name.firstName, lastName: change.name.lastName }),
    ...(change.initials === undefined ? {} : { initials: change.initials }),
    ...(change.timekeeperName === undefined ? {} : { timekeeperName: change.timekeeperName }),
    ...(change.timekeeperInitials === undefined ? {} : { timekeeperInitials: change.timekeeperInitials }) } };
}

export const CanonicalCredentialCreationSchema = z.strictObject({
  operationId: z.uuid(), keyId: z.uuid(), generation: z.number().int().safe().positive(),
  phase: z.enum(["planned", "ready"]), protectedRevision: z.number().int().safe().positive().optional(),
});

export const SignUpOperationSchema = z.strictObject({
  schemaVersion: z.literal(2),
  kind: z.literal("sign-up"),
  operationId: z.uuid(),
  profileId: z.uuid(),
  commandId: z.uuid(),
  writeId: z.uuid(),
  emailKey: z.string().regex(/^[0-9a-f]{64}$/u).nullable(),
  relay: z.strictObject({
    email: ProfileRegistryRowSchema.shape.relayEmail.unwrap(),
    salt: z.string().regex(/^[0-9a-f]{32}$/u),
    passwordVerifier: z.string().regex(/^[0-9a-f]{64}$/u),
  }).optional(),
  workspace: z.literal(true).optional(),
  firstName: z.string().min(1).optional(),
  lastName: z.string().min(1).optional(),
  createdAt: IsoInstantSchema,
  commandFingerprint: z.string().regex(/^[0-9a-f]{64}$/u),
  expectedRevision: z.number().int().safe().positive().optional(),
  credentials: CanonicalCredentialCreationSchema,
  onboarding: SignUpOnboardingSchema.optional(),
  phase: z.enum(["applying", "publishing"]),
}).refine(operation => operation.workspace
  ? operation.emailKey === null && operation.firstName === undefined && operation.lastName === undefined
    && operation.expectedRevision === undefined && operation.onboarding === undefined
  : operation.firstName !== undefined && operation.lastName !== undefined, "profile-registration-invalid")
  .refine(operation => operation.emailKey !== null || operation.relay === undefined, "profile-setup-login-conflict");

const LogoutFingerprintSchema = z.string().regex(/^[a-f0-9]{64}$/u);
export const LogoutSettlementSchema = z.strictObject({
  phase: z.enum(["prepared", "commit-intent", "done"]),
  stoppedAt: IsoInstantSchema,
  processId: z.number().int().positive(),
  before: LogoutFingerprintSchema,
  after: LogoutFingerprintSchema.optional(),
  requests: z.array(CanonicalCrashRecoveryRequestSchema).max(100_000),
}).refine(value => value.phase === "prepared" ? value.after === undefined : value.after !== undefined, "logout settlement fingerprint prefix invalid");

export const LogoutOperationSchema = z.strictObject({
  schemaVersion: z.literal(3),
  kind: z.literal("logout"),
  operationId: z.uuid(),
  profileId: z.uuid(),
  sessionGeneration: z.number().int().safe().nonnegative(),
  source: z.strictObject({ database: FileIdentitySchema }),
  settlement: LogoutSettlementSchema.optional(),
  at: IsoInstantSchema,
  phase: z.enum(["admitted", "cancelling", "incomplete", "complete"]),
});

export const DuoReenrolOperationSchema = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.literal("duo-reenrol"),
  first: FirstDuoBindingSchema.optional(),
  operationId: z.uuid(),
  profileId: z.uuid(),
  createdAt: IsoInstantSchema,
  draft: z.strictObject({ accountId: z.uuid(), generation: z.number().int().safe().positive(), attempts: z.array(SignUpDuoAttemptSchema) }),
  commit: DuoReenrolCommitIntentSchema.optional(),
  abort: z.strictObject({ abortedAt: IsoInstantSchema }).optional(),
}).refine(value => value.first === undefined || value.first.operationId === value.operationId, "first-duo-operation-mismatch")
.refine(value => value.commit === undefined || value.commit.first?.operationId === value.first?.operationId
  && value.commit.first?.epoch === value.first?.epoch && value.commit.first?.protectedRevision === value.first?.protectedRevision, "first-duo-binding-mismatch")
.refine(value => value.commit === undefined || value.abort === undefined && value.commit.accountId === value.draft.accountId, "duo-reenrol-operation-invalid");
export type DuoReenrolOperation = z.infer<typeof DuoReenrolOperationSchema>;

export type SignUpOperation = z.infer<typeof SignUpOperationSchema>;

export function assertProvedDuoMethods(draft: Readonly<{ accountId: string; generation: number; attempts: readonly SignUpDuoAttempt[] }>): void {
  const attempt = draft.attempts.findLast(entry => entry.generation === draft.generation);
  if (attempt?.state !== "complete" || attempt.scope?.accountId !== draft.accountId || attempt.providerClosedAt === undefined
    || attempt.ceremony === undefined || attempt.portal !== undefined && attempt.ceremony.credentialId !== attempt.portal.credentialId
    || attempt.operatorConfirmedAt === undefined && attempt.portal === undefined) {
    throw new Error("profile-onboarding-incomplete");
  }
}

export function assertFinishedProfileOnboarding(operation: SignUpOperation): void {
  const draft = operation.onboarding;
  if (draft === undefined || draft.finish === undefined || draft.abort !== undefined) throw new Error("profile-onboarding-incomplete");
  assertProvedDuoMethods(draft);
}
export type LogoutOperation = z.infer<typeof LogoutOperationSchema>;
export const ProfileOperationSchema = z.union([SignUpOperationSchema, LogoutOperationSchema, DuoReenrolOperationSchema]);
export type ProfileOperation = SignUpOperation | LogoutOperation | DuoReenrolOperation;
