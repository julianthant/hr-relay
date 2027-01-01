import { ProfileIdentitySchema, type ProfileIdentity } from "../../../models/profiles/profile-identity.js";
import type { RuntimeAdmission } from "../../storage/admission/admission.js";
import { authenticateSavedSettings } from "../../storage/sqlite/settings-storage.js";
import { selectActiveRunSettings } from "../../runs/settings/run-settings.js";
import { StoredConfigSchema } from "../../../models/config/snapshot.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { systemClock, type Clock } from "../../../rules/time/clock.js";
import type { HostConfigFacts } from "../../../models/config/host-display.js";
import type { CredentialStore } from "../../../models/config/credential-store.js";
import { resolveConfigWithProvenance, type AdmittedRuntimeStoragePair } from "../../app/config/resolve.js";
import { SettingsRuntimeStatusSchema, SETTINGS_SCHEMA_HASH, initialSettingsFileRecord, settingsRuntimeIdentity, type SettingsFileRecord, type SettingsRuntimeIdentity, type SettingsRuntimeStatus } from "../../../models/config/settings.js";
import { PROTECTED_SETTINGS_SCHEMA_HASH, protectedSettingsReadback, type ProtectedSettingsReadback, type ProtectedStoreRecord } from "../../../models/config/protected-settings.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { randomUUID } from "node:crypto";
import { resolvePersonPreferences } from "../../../models/config/person-preferences.js";
import { createKeepAwake, type KeepAwakeOptions } from "./keep-awake.js";

export function readSettings(repositories: AuthorityRepositories): SettingsFileRecord {
  const current = repositories.settingsCurrent.get();
  if (current === undefined) {
    const initial = initialSettingsFileRecord();
    const active = repositories.runtimeConfig.get();
    if (repositories.settingsCurrent.hasHistory() || repositories.settingsCurrent.hasAuditHistory()
      || repositories.runtimeConfig.hasAdvancedHistory()
      || (active === undefined && repositories.runtimeConfig.hasHistory())
      || (active !== undefined && (active.settingsRevision !== initial.revision
        || active.settingsFingerprint !== initial.settingsFingerprint))) {
      throw new Error("settings-current-missing-with-history");
    }
    if (active !== undefined) repositories.runtimeConfig.requireActive({ settingsRevision: active.settingsRevision,
      settingsFingerprint: active.settingsFingerprint, configFingerprint: active.configFingerprint });
    return initial;
  }
  const command = repositories.commands.getSettingsHistory(current.commandId);
  if (command === undefined) throw new Error(`settings revision ${String(current.revision)} has no durable command journal`);
  const audit = repositories.commandAudits.findSettingsHistory(current.commandId);
  authenticateSavedSettings(current,command,audit);
  return Object.freeze({
    revision: current.revision,
    settingsSchemaHash: SETTINGS_SCHEMA_HASH,
    settingsFingerprint: current.settingsFingerprint,
    settings: current.settings,
  });
}

export function readBootSettings(repositories: AuthorityRepositories): SettingsFileRecord {
  const record = readSettings(repositories);
  if (repositories.runtimeConfig.get() === undefined
    && (record.revision > 1 || repositories.runtimeConfig.hasHistory())) {
    throw new Error("dashboard settings/runtime authority is missing despite durable revision evidence");
  }
  return record;
}

export function requireCurrentSettings(record: SettingsFileRecord, repositories: AuthorityRepositories): void {
  const current = readSettings(repositories);
  if (canonicalJsonStringify(current) !== canonicalJsonStringify(record)) {
    throw new Error("settings changed after worker boot; restart activation is required");
  }
}

export function readAdmittedProfileIdentity(machine: RuntimeAdmission, admission: RuntimeAdmission): ProfileIdentity | undefined {
  admission.assertProfileRuntime();
  const registry = machine.readProfileRegistry(), profileId = admission.profileBinding.profileId;
  const person = registry.profiles.find(row => row.profileId === profileId);
  if (person === undefined || registry.activeProfileId !== profileId) throw new Error("PROFILE_AUTHORITY_UNAVAILABLE");
  admission.assertProfileRuntime();
  if (person.registration.workspace && (person.timekeeperName === undefined || person.timekeeperInitials === undefined)) return undefined;
  return ProfileIdentitySchema.parse({ profileId, sessionEpoch: registry.sessionGeneration, displayName: person.timekeeperName, initials: person.timekeeperInitials });
}

export function createCredentialSecretSource(store: Pick<CredentialStore, "read">, identity?: () => ProfileIdentity | undefined) {
  return Object.freeze({ read: () => {
    const record = store.read(), profileIdentity = identity?.();
    return { ...record, ...(profileIdentity === undefined ? {} : { profileIdentity }) };
  } });
}

export interface ProtectedSettingsRuntimeSnapshot {
  readonly protectedSchemaHash: string;
  readonly readback: ProtectedSettingsReadback;
  readonly record: ProtectedStoreRecord;
}

export function createProtectedSettingsRuntimeReader(store: Pick<CredentialStore, "read">): Readonly<{ read(): ProtectedSettingsRuntimeSnapshot }> {
  return Object.freeze({ read: () => {
    const record = store.read();
    return Object.freeze({
      protectedSchemaHash: PROTECTED_SETTINGS_SCHEMA_HASH,
      readback: protectedSettingsReadback(record),
      record,
    });
  } });
}

export interface SettingsRuntimeSnapshot {
  readonly record: SettingsFileRecord;
  readonly runtimeStatus: SettingsRuntimeStatus;
}

export function createSettingsRuntimeReader(input: Readonly<{
  hostFacts: HostConfigFacts;
  clock: Clock;
  runtimeStoragePair?: AdmittedRuntimeStoragePair;
  active: SettingsRuntimeIdentity | ((repositories: AuthorityRepositories) => SettingsRuntimeIdentity);
}>): Readonly<{ read(repositories: AuthorityRepositories): SettingsRuntimeSnapshot }> {
  return Object.freeze({
    read: (repositories) => {
      const active = typeof input.active === "function" ? input.active(repositories) : input.active;
      repositories.runtimeConfig.requireActive({
        settingsRevision: active.settingsRevision,
        settingsFingerprint: active.settingsFingerprint,
        configFingerprint: active.configFingerprint,
      });
      const record = readSettings(repositories);
      return Object.freeze({ record, runtimeStatus: settingsRuntimeStatus(input, record, active) });
    },
  });
}

export function settingsRuntimeStatus(input: Readonly<{ hostFacts: HostConfigFacts; clock: Clock; runtimeStoragePair?: AdmittedRuntimeStoragePair }>,
  record: SettingsFileRecord, active: SettingsRuntimeIdentity): SettingsRuntimeStatus {
  return settingsRuntimeStatusOf(record, active, resolveConfigWithProvenance(record.settings, input.hostFacts, input.clock, input.runtimeStoragePair).fingerprint);
}

export function settingsRuntimeStatusOf(record: SettingsFileRecord, active: SettingsRuntimeIdentity, resolvedFingerprint: string): SettingsRuntimeStatus {
  const persisted = settingsRuntimeIdentity(record, resolvedFingerprint);
  return SettingsRuntimeStatusSchema.parse(canonicalJsonStringify(persisted) === canonicalJsonStringify(active)
    ? { state: "current", identity: active } : { state: "restart-required", active, persisted });
}

export function withCurrentSettings<Result>(
  repositories: AuthorityRepositories,
  expected: Readonly<{ revision: number; settingsFingerprint: string }>,
  work: () => Result,
): Result {
  const current = readSettings(repositories);
  if (current.revision !== expected.revision || current.settingsFingerprint !== expected.settingsFingerprint) {
    throw new Error("settings changed after worker boot; restart activation is required");
  }
  return work();
}

export function activeSettingsRuntimeIdentity(repositories: AuthorityRepositories): SettingsRuntimeIdentity {
 const active = repositories.runtimeConfig.get();
 if (active === undefined) throw new Error("settings-runtime-active-missing");
 return { settingsSchemaHash: SETTINGS_SCHEMA_HASH, settingsRevision: active.settingsRevision, settingsFingerprint: active.settingsFingerprint,
  configFingerprint: active.configFingerprint };
}
export function activeSettingsConfig(repositories: AuthorityRepositories) {
 return StoredConfigSchema.parse(selectActiveRunSettings(repositories).config);
}

export function startSettingsKeepAwake(input: KeepAwakeOptions & Readonly<{
  database: AuthorityDatabase;
}>) {
  const { database } = input;
  const holder = createKeepAwake(input);
  let closing: Promise<void> | undefined, closed = false;
  let lastObservation: { key: string; needed: boolean } | undefined;
  const observe = async (): Promise<void> => {
    if (closing !== undefined) return;
    const key = JSON.stringify(database.changeKey());
    if (lastObservation?.key !== key) {
      const needed = database.withAuthorityReadSnapshot(() => {
        const settings = readSettings(database.authority);
        return resolvePersonPreferences(settings.settings.preferences).preventSleepWhileRunning
          && database.dashboard.readApplicationActivity("non-terminal-runs").length > 0;
      });
      lastObservation = { key, needed };
    }
    await holder.update(lastObservation.needed);
  };
  const report = () => input.debugEvents.emit({ category: "boot", phase: "failed", area: "keep-awake",
    reason: "keep-awake-observation-failed", correlationId: randomUUID() });
  const revision = database.changes.trackAuthorityTables(["settings", "settings_snapshots", "commands", "command_audits", "runs"], "poll-hint");
  let observed: number | undefined, safetyAt = -Infinity;
  const poll = async () => {
    const current = revision(), now = systemClock.monotonicMs();
    if (current !== undefined && current === observed && now < safetyAt) return;
    await observe();
    observed = current;
    safetyAt = now + 60_000;
  };
  const timer = setInterval(() => { void poll().catch(report); }, 1000);
  timer.unref();
  void poll().catch(report);
  const stop = (): Promise<void> => {
    if (closing !== undefined) return closing;
    clearInterval(timer);
    closing = holder.stop().then(() => { closed = true; });
    return closing;
  };
  return Object.freeze({ observe, hasUnquiescedWork: () => closing !== undefined && !closed,
    requestCancellation() { void stop(); }, awaitCancellation: stop });
}
