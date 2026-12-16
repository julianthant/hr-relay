import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { CredentialStore } from "../../models/config/credential-store.js";
import type { HostConfigFacts } from "../../models/config/host-display.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../rules/identity/ids.js";
import type { Clock } from "../../rules/time/clock.js";
import { createChatGptAccountService } from "../accounts/chatgpt-account-service.js";
import { resolveConfigWithProvenance } from "../app/config/resolve.js";
import { activeSettingsConfig, activeSettingsRuntimeIdentity, createCredentialSecretSource, readAdmittedProfileIdentity, readBootSettings } from "../runtime/settings/settings-runtime.js";
import { requireRuntimeAdmission } from "../storage/admission/admission-identity.js";
import type { RuntimeAdmission } from "../storage/admission/admission.js";
import { createSessionBackups } from "../storage/maintenance/session-backups.js";
import { RuntimeCustodyUncertainError } from "../storage/maintenance/startup-person-stores.js";
import { AuthorityDatabase } from "../storage/sqlite/authority-database.js";
import { selectedAuthorityOptions, type OpenedSelectedAuthority, type ProfileStorageDependencies } from "./selected-context-preparation.js";

export function captureSelectedProfileStorage(machineAdmission: RuntimeAdmission) {
  const machine = requireRuntimeAdmission(machineAdmission);
  const selection = machine.readProfileRegistry();
  const profileId = selection.activeProfileId, epoch = selection.sessionGeneration;
  if (profileId === null) throw new Error("profile-session-stale");
  const authorityPath = join(machine.stateRoot, "profiles", profileId, "state.db");
  const assertCurrent = (): void => {
    machine.checks.assertStateRoot(authorityPath);
    const current = machine.readProfileRegistry();
    if (current.activeProfileId !== profileId || current.sessionGeneration !== epoch
      || !current.profiles.some(row => row.profileId === profileId && row.lifecycle === "ready" && row.credentialState === "saved")) {
      throw new Error("profile-session-stale");
    }
  };
  assertCurrent();
  return Object.freeze({ profileId, epoch, authorityPath, assertCurrent });
}

function initializeSettings(database: AuthorityDatabase, assertCurrent: () => void,
  resolveSettings: (settings: unknown) => ReturnType<typeof resolveConfigWithProvenance>, input: StorageInput) {
  database.withAuthorityTransaction(repositories => {
    assertCurrent();
    const saved = readBootSettings(repositories);
    if (repositories.runtimeConfig.get() !== undefined) return;
    const resolved = resolveSettings(saved.settings);
    const now = input.clock.now().toISOString(), configSnapshotId = randomUUID();
    const snapshot = { configSnapshotId, revision: saved.revision, fingerprint: resolved.fingerprint, capturedAt: now,
      capturedBy: LOCAL_OPERATOR_ACTOR_ID, config: resolved.config, preferences: resolved.preferences, preferencesFingerprint: resolved.preferencesFingerprint, provenance: resolved.provenance };
    repositories.runtimeConfig.initialize(snapshot);
  });
}

function bindAccount(account: ReturnType<typeof createChatGptAccountService>, admission: RuntimeAdmission, assertCurrent: () => void) {
  return Object.freeze({
    readAuthority: async (expectedAdmission: RuntimeAdmission = admission) => {
      if (expectedAdmission !== admission) throw new Error("profile-account-owner-mismatch");
      assertCurrent();
      const captured = await account.readAuthority(admission);
      assertCurrent();
      return captured;
    },
    revalidateAuthority: (captured: Parameters<typeof account.revalidateAuthority>[0], expectedAdmission: RuntimeAdmission = admission) => {
      if (expectedAdmission !== admission) throw new Error("profile-account-owner-mismatch");
      assertCurrent();
      return account.revalidateAuthority(captured, admission);
    },
  });
}

type StorageInput = Readonly<{
  machineAdmission: RuntimeAdmission;
  admission: RuntimeAdmission;
  credentials: CredentialStore;
  hostFacts: HostConfigFacts;
  clock: Clock;
  assertOrdinaryOwner?: () => void;
  deferSlowOperations?: boolean; opened?: OpenedSelectedAuthority;
}>;

function storageAccess(input: StorageInput, assertProfileBrowserRoot: ProfileStorageDependencies["assertProfileBrowserRoot"]) {
  const admission = requireRuntimeAdmission(input.admission);
  const machine = requireRuntimeAdmission(input.machineAdmission);
  admission.assertProfileRuntime();
  const binding = admission.profileBinding;
  const selected = captureSelectedProfileStorage(machine);
  if (selected.profileId !== binding.profileId || selected.authorityPath !== join(admission.stateRoot, "state.db")) throw new Error("profile-account-owner-mismatch");
  const assertCurrent = (): void => {
    input.assertOrdinaryOwner?.();
    admission.assertProfileRuntime();
    selected.assertCurrent();
  };
  assertCurrent();
  const stateRoot = admission.stateRoot;
  const resolveSettings = (settings: unknown) => {
    assertCurrent();
    const resolved = resolveConfigWithProvenance(settings, input.hostFacts, input.clock, { stateRoot, artifactRoot: admission.artifactRoot });
    assertProfileBrowserRoot(admission, resolved.config.paths.browserProfileRoot);
    return resolved;
  };
  return { admission, machine, selected, assertCurrent, stateRoot, resolveSettings };
}

export function composeSelectedProfileStorage({ assertProfileBrowserRoot, composeProfileSettings,
  createSlowOperationEvents, attachStorageSlowOperations }: ProfileStorageDependencies, input: StorageInput) {
  const { admission, machine, selected, assertCurrent, stateRoot, resolveSettings } = storageAccess(input, assertProfileBrowserRoot);
  const slowOperations = input.opened?.slowOperations ?? createSlowOperationEvents("http", input.clock);
  const database = input.opened?.database
    ?? AuthorityDatabase.open(admission, selectedAuthorityOptions(stateRoot), { clock: input.clock, credentials: input.credentials, slowOperation: slowOperations.hook });
  if (input.deferSlowOperations !== true) attachStorageSlowOperations(slowOperations, database, input.clock, stateRoot);
  const sessionBackups = createSessionBackups({ admission, database, clock: input.clock, directory: join(stateRoot, "backups", "authority") });
  try {
    initializeSettings(database, assertCurrent, resolveSettings, input);
    assertProfileBrowserRoot(admission, database.withAuthorityReadSnapshot(() => activeSettingsConfig(database.authority)).paths.browserProfileRoot);
    const account = createChatGptAccountService({ admission, stateRoot, clock: input.clock });
    const reader = composeProfileSettings({ database, hostFacts: input.hostFacts, clock: input.clock,
      runtimeStoragePair: { stateRoot, artifactRoot: admission.artifactRoot }, active: activeSettingsRuntimeIdentity });
    const settings = Object.freeze({ read: () => {
      assertCurrent();
      const value = reader.read();
      assertCurrent();
      return value;
    } });
    const protectedSecrets = createCredentialSecretSource({ read: () => { assertCurrent(); return input.credentials.read(); } }, () => { const identity = readAdmittedProfileIdentity(machine, admission); assertCurrent(); return identity; });
    const accountAuthority = bindAccount(account, admission, assertCurrent);
    return Object.freeze({ admission, profileEpoch: selected.epoch, credentials: input.credentials, database, account, accountAuthority, settings, protectedSecrets, assertCurrent, resolveSettings, sessionBackups,
      attachSlowOperations: slowOperations.attach });
  } catch (error) {
    sessionBackups.requestCancellation();
    try { database.close(); }
    catch (closeError) { throw new RuntimeCustodyUncertainError([error, closeError]); }
    throw error;
  }
}
