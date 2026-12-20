import * as contexts from "../../../../src/backend/profiles/session-context.js";
import { type SignUpOperation, readyPeople, deriveProfileNames, ProfileNameValidationError } from "../../../../src/models/profiles/profile.js";
import type { OnboardingProfileSession, ProfileRefusal } from "../../../../src/backend/profiles/profile-session.js";
import { issueOnboardingSession } from "../../../../src/backend/profiles/session-drafts.js";
import { readOperations, refusal, admittedProfile, writeOperation, storeFor, deleteOperation } from "../../../../src/backend/profiles/session-authority.js";
import { ProtectedValueSchemas, ProtectedSettingsApplyInputSchema, PROTECTED_SETTINGS_SCHEMA_HASH } from "../../../../src/models/config/protected-settings.js";
import { z } from "zod";
import { IsoInstantSchema } from "../../../../src/rules/identity/ids.js";
import { initialDocument, CredentialStoreCommitUncertainError } from "../../../../src/backend/storage/configuration/credential-store.js";
import { initializeCanonicalCredentials } from "../../../../src/backend/storage/configuration/canonical-credential-store.js";
import { withProfileLock } from "../../../../src/backend/profiles/registry.js";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { withOperationProof } from "../../../../src/backend/storage/configuration/credential-safe-file.js";
import { bindProfileSession } from "../../../../src/backend/profiles/profile-session.js";

type SessionContext = contexts.SessionContext;
export { contexts };

export function historicalSession(ctx: SessionContext) {
  return { signUp: (fields: SignUpFields) => withOperationProof(() => createDraft(ctx, fields)) };
}

export function historicalPorts(input: Parameters<typeof contexts.createSessionContext>[0]) {
  const ctx = contexts.createSessionContext(input);
  const { session, settlement } = bindProfileSession(ctx);
  return { session: { ...session, ...historicalSession(ctx) }, settlement };
}

type SignUpFields = {
  readonly firstName: string;
  readonly lastName: string;
  readonly ucpathUsername?: string;
  readonly ucpathPassword?: string;
  readonly createdAt: string;
};

function setupConflict(ctx: SessionContext) {
  const selection = ctx.registry.read(), operations = readOperations(ctx);
  if (operations.some(entry => entry.kind === "sign-up") || readyPeople(selection.profiles).length > 0) return refusal("PROFILE_ALREADY_SET_UP");
  if (selection.profiles.some(row => row.lifecycle === "cancelling") || operations.some(entry => entry.kind === "logout" && entry.phase !== "complete")) return refusal("PROFILE_LOGOUT_INCOMPLETE");
  if (selection.activeProfileId !== null) return refusal("PROFILE_TRANSITION_BLOCKED");
  return undefined;
}

function signUpLocked(ctx: SessionContext, fields: SignUpFields, names: ReturnType<typeof deriveProfileNames>): OnboardingProfileSession | ProfileRefusal {
  ctx.admission.assertWritable();
  const conflict = setupConflict(ctx);
  if (conflict !== undefined) return conflict;
  if ("email" in fields || "password" in fields) return refusal("PROFILE_SETUP_REFUSED");
  const username = ProtectedValueSchemas.ucpathUserId.safeParse(fields.ucpathUsername);
  const password = ProtectedValueSchemas.ucpathPassword.safeParse(fields.ucpathPassword);
  if (!username.success || !password.success || !z.email().safeParse(username.data.trim()).success || !/@ucsd\.edu$/iu.test(username.data.trim())) {
    return refusal("PROFILE_SETUP_REFUSED");
  }
  const operation = ctx.admission.machine.beginProfileSignUp({
    firstName: names.firstName, lastName: names.lastName, createdAt: IsoInstantSchema.parse(fields.createdAt), commandFingerprint: "a".repeat(64),
  });
  return initializeSignUp(ctx, operation, names, { username: username.data, password: password.data });
}

function initializeSignUp(ctx: SessionContext, operation: SignUpOperation, names: ReturnType<typeof deriveProfileNames>, credentials: { username: string; password: string }): OnboardingProfileSession | ProfileRefusal {
  if (operation.onboarding === undefined || operation.phase !== "applying" && !(operation.phase === "publishing" && operation.onboarding.finish !== undefined)) return refusal("PROFILE_AUTHORITY_UNAVAILABLE");
  if (operation.onboarding.abort !== undefined) return refusal("PROFILE_TRANSITION_BLOCKED");
  if (operation.firstName !== names.firstName || operation.lastName !== names.lastName) return refusal("PROFILE_SETUP_REFUSED");
  ctx.registry.ensureRoot(operation.profileId);
  const profile = admittedProfile(ctx, operation.profileId), initial = initialDocument();
  initializeCanonicalCredentials(ctx.admission, profile, operation, { revision: initial.record.revision, value: initial });
  if (operation.credentials.phase !== "ready") {
    operation = { ...operation, credentials: { ...operation.credentials, phase: "ready", protectedRevision: initial.record.revision } };
    writeOperation(ctx, operation);
  }
  return saveSignUp(ctx, operation, storeFor(ctx, operation.profileId, profile), credentials);
}

function saveSignUp(ctx: SessionContext, operation: SignUpOperation, store: ReturnType<typeof storeFor>, credentials: { username: string; password: string }): OnboardingProfileSession | ProfileRefusal {
  operation = readOperations(ctx).find((entry): entry is SignUpOperation => entry.kind === "sign-up" && entry.operationId === operation?.operationId) ?? operation;
  let revision = operation.expectedRevision;
  if (revision === undefined) {
    revision = store.read().revision;
    operation = { ...operation, expectedRevision: revision };
    writeOperation(ctx, operation);
  }
  if (!store.ownsCommandId(operation.commandId)) {
    try {
      const applied = store.apply(ProtectedSettingsApplyInputSchema.parse({
        commandId: operation.commandId,
        commandFingerprint: operation.commandFingerprint,
        expectedRevision: revision,
        protectedSchemaHash: PROTECTED_SETTINGS_SCHEMA_HASH,
        writeId: operation.writeId,
        updatedAt: operation.createdAt,
        entries: {
          ucpathUserId: { set: credentials.username },
          ucpathPassword: { set: credentials.password },
        },
      }));
      if (applied.state !== "applied" && !store.ownsCommandId(operation.commandId)) {
        deleteOperation(ctx, operation.operationId);
        discardUnpublished(ctx, operation.profileId);
        return refusal("PROFILE_SETUP_REFUSED");
      }
    } catch (error) {
      if (!(error instanceof CredentialStoreCommitUncertainError)) throw error;
      if (!store.ownsCommandId(operation.commandId)) return refusal("PROFILE_SETUP_REFUSED");
    }
  }
  if (store.ownsCommandId(operation.commandId)) {
    const current = store.read().entries;
    const same = current.ucpathUserId?.value === credentials.username
      && current.ucpathPassword?.value === credentials.password;
    if (!same) return refusal("PROFILE_SETUP_REFUSED");
  }
  return issueOnboardingSession(ctx, operation);
}

function createDraft(ctx: SessionContext, fields: SignUpFields): OnboardingProfileSession | ProfileRefusal {
  let names: ReturnType<typeof deriveProfileNames>;
  try {
    names = deriveProfileNames(fields.firstName, fields.lastName);
  } catch (error) {
    if (error instanceof ProfileNameValidationError) return refusal("PROFILE_NAME_REFUSED");
    throw error;
  }
  ctx.admission.assertWritable();
  ctx.admission.lifetime.assertRuntimeAvailable();
  return withProfileLock(ctx.machineRoot, () => signUpLocked(ctx, fields, names));
}

function discardUnpublished(ctx: SessionContext, profileId: string): void {
  const root = ctx.registry.profileRoot(profileId);
  if (!existsSync(join(root, "credentials", "protected.json"))) rmSync(root, { recursive: true, force: true });
}
