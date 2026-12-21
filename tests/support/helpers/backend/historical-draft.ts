import { type SignUpOperation, readyPeople, deriveProfileNames, ProfileNameValidationError } from "../../../../src/models/profiles/profile.js";
import { bindProfileSession, type OnboardingProfileSession, type ProfileRefusal } from "../../../../src/backend/profiles/profile-session.js";
import { ProtectedValueSchemas, ProtectedSettingsApplyInputSchema, PROTECTED_SETTINGS_SCHEMA_HASH } from "../../../../src/models/config/protected-settings.js";
import { z } from "zod";
import { IsoInstantSchema } from "../../../../src/rules/identity/ids.js";
import { initialDocument } from "../../../../src/models/config/credential-document.js";
import { initializeCanonicalCredentials } from "../../../../src/backend/storage/configuration/canonical-credential-store.js";
import { assertCredentialStoreOwner } from "../../../../src/backend/storage/configuration/credential-store-owner.js";
import { CredentialStoreCommitUncertainError } from "../../../../src/models/config/credential-commit-error.js";
import { type createBoundProfileCredentialStore, findProfileFixtureAdmission, registerBoundProfile, unregisterBoundProfile } from "../synthetic-database-admission.js";
import type { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { createProfileRegistry, withProfileLock } from "../../../../src/backend/profiles/registry.js";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { withOperationProof } from "../../../../src/backend/storage/configuration/credential-safe-file.js";
import { randomUUID } from "node:crypto";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { operatorFailureSentence } from "../../../../src/models/failures/error-catalog.js";
import type { CredentialStore } from "../../../../src/models/config/credential-store.js";

type SessionInput = Parameters<typeof bindProfileSession>[0];
type SessionContext = Parameters<typeof bindProfileSession>[1] & {
  input: SessionInput;
  createDraftStore: typeof createBoundProfileCredentialStore;
  registry: ReturnType<typeof createProfileRegistry>;
  admission: SessionInput["admission"];
};

export function historicalPorts(input: SessionInput, createDraftStore: typeof createBoundProfileCredentialStore) {
  const ownership: Parameters<typeof bindProfileSession>[1] = { onboardingSessions: new Map(), storageAdmissions: new Map() };
  const { session, settlement } = bindProfileSession(input, ownership);
  const ctx = { ...ownership, input, createDraftStore, admission: input.admission, registry: createProfileRegistry(input.admission) };
  function signUp(fields: SignUpFields): OnboardingProfileSession | ProfileRefusal {
    const result = withOperationProof(() => createDraft(ctx, fields));
    if (result.state === "refused") return result;
    return { ...session.readOnboarding(result.token, result.operationId), token: result.token };
  }
  return { session: { ...session, signUp }, settlement };
}

function refusal(code: ProfileRefusal["code"]): ProfileRefusal {
  return { state: "refused", code, message: operatorFailureSentence(code) };
}

type Draft = Pick<OnboardingProfileSession, "state" | "token" | "operationId"> | ProfileRefusal;

type SignUpFields = {
  readonly firstName: string;
  readonly lastName: string;
  readonly ucpathUsername?: string;
  readonly ucpathPassword?: string;
  readonly createdAt: string;
};

function setupConflict(ctx: SessionContext) {
  const selection = ctx.registry.read(), operations = ctx.admission.machine.readProfileOperations();
  if (operations.some(entry => entry.kind === "sign-up") || readyPeople(selection.profiles).length > 0) return refusal("PROFILE_ALREADY_SET_UP");
  if (selection.profiles.some(row => row.lifecycle === "cancelling") || operations.some(entry => entry.kind === "logout" && entry.phase !== "complete")) return refusal("PROFILE_LOGOUT_INCOMPLETE");
  if (selection.activeProfileId !== null) return refusal("PROFILE_TRANSITION_BLOCKED");
  return undefined;
}

function signUpLocked(ctx: SessionContext, fields: SignUpFields, names: ReturnType<typeof deriveProfileNames>): Draft {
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

function initializeSignUp(ctx: SessionContext, operation: SignUpOperation, names: ReturnType<typeof deriveProfileNames>, credentials: Credentials): Draft {
  if (operation.onboarding === undefined || operation.phase !== "applying") return refusal("PROFILE_AUTHORITY_UNAVAILABLE");
  if (operation.onboarding.abort !== undefined) return refusal("PROFILE_TRANSITION_BLOCKED");
  if (operation.firstName !== names.firstName || operation.lastName !== names.lastName) return refusal("PROFILE_SETUP_REFUSED");
  ctx.registry.ensureRoot(operation.profileId);
  const profile = ctx.admission.profiles.admitProfile(operation.profileId);
  ctx.storageAdmissions.set(operation.profileId, { ordinary: profile });
  if (profile.checks.isProfileInitialization() && !existsSync(join(profile.stateRoot, "state.db"))) AuthorityDatabase.stopped.initializeProfile(profile);
  if (profile.stateRoot !== ctx.registry.profileRoot(operation.profileId)) throw new Error("historical profile root mismatch");
  profile.checks.assertStateRoot(profile.stateRoot);
  const initial = initialDocument();
  initializeCanonicalCredentials(ctx.admission, profile, operation, { revision: initial.record.revision, value: initial });
  if (operation.credentials.phase !== "ready") {
    operation = { ...operation, credentials: { ...operation.credentials, phase: "ready", protectedRevision: initial.record.revision } };
    ctx.admission.machine.publishProfileOperation(operation);
  }
  const store = ctx.input.credentialsFor?.(profile, "ordinary") ?? ownedCredentials(ctx, profile);
  assertCredentialStoreOwner(store, profile);
  return saveSignUp(ctx, operation, store, credentials);
}

function ownedCredentials(ctx: SessionContext, profile: RuntimeAdmission): CredentialStore {
  if (findProfileFixtureAdmission(profile.stateRoot) !== undefined) throw new Error("historical-draft-profile-already-bound");
  registerBoundProfile(profile, ctx.admission);
  try { return ctx.createDraftStore(profile, { stateRoot: profile.stateRoot, hooks: ctx.input.credentialHooks }); }
  finally { unregisterBoundProfile(profile); }
}

type Credentials = { username: string; password: string };
type SavedSignUp = Readonly<{ operation: SignUpOperation; revision: number; store: CredentialStore; credentials: Credentials }>;

function savedSignUp(ctx: SessionContext, operation: SignUpOperation, store: CredentialStore): Pick<SavedSignUp, "operation" | "revision"> {
  ctx.registry.read();
  const saved = ctx.admission.machine.readProfileOperations().find(entry => entry.operationId === operation.operationId);
  if (saved?.kind !== "sign-up" || saved.profileId !== operation.profileId) throw new Error("historical operation missing");
  if (saved.expectedRevision !== undefined) return { operation: saved, revision: saved.expectedRevision };
  const revision = store.read().revision, published = { ...saved, expectedRevision: revision };
  ctx.admission.machine.publishProfileOperation(published);
  return { operation: published, revision };
}

function applyCredentials(ctx: SessionContext, { operation, revision, store, credentials }: SavedSignUp): ProfileRefusal | undefined {
  if (store.ownsCommandId(operation.commandId)) return undefined;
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
    if (applied.state === "applied" || store.ownsCommandId(operation.commandId)) return undefined;
    ctx.admission.machine.publishProfileOperation(operation.operationId);
    discardUnpublished(ctx, operation.profileId);
    return refusal("PROFILE_SETUP_REFUSED");
  } catch (error) {
    if (!(error instanceof CredentialStoreCommitUncertainError)) throw error;
    return store.ownsCommandId(operation.commandId) ? undefined : refusal("PROFILE_SETUP_REFUSED");
  }
}

function saveSignUp(ctx: SessionContext, pending: SignUpOperation, store: CredentialStore, credentials: Credentials): Draft {
  const { operation, revision } = savedSignUp(ctx, pending, store);
  const refused = applyCredentials(ctx, { operation, revision, store, credentials });
  if (refused !== undefined) return refused;
  if (!store.ownsCommandId(operation.commandId)) return refusal("PROFILE_SETUP_REFUSED");
  const current = store.read().entries;
  if (current.ucpathUserId?.value !== credentials.username || current.ucpathPassword?.value !== credentials.password) return refusal("PROFILE_SETUP_REFUSED");
  const token = randomUUID(), operationId = operation.operationId;
  ctx.onboardingSessions.set(token, { operationId, epoch: ctx.registry.read().sessionGeneration });
  return { state: "onboarding", token, operationId };
}

function createDraft(ctx: SessionContext, fields: SignUpFields): Draft {
  let names: ReturnType<typeof deriveProfileNames>;
  try {
    names = deriveProfileNames(fields.firstName, fields.lastName);
  } catch (error) {
    if (error instanceof ProfileNameValidationError) return refusal("PROFILE_NAME_REFUSED");
    throw error;
  }
  ctx.admission.assertWritable();
  ctx.admission.lifetime.assertRuntimeAvailable();
  return withProfileLock(ctx.admission.stateRoot, () => signUpLocked(ctx, fields, names));
}

function discardUnpublished(ctx: SessionContext, profileId: string): void {
  const root = ctx.registry.profileRoot(profileId);
  if (!existsSync(join(root, "credentials", "protected.json"))) rmSync(root, { recursive: true, force: true });
}
