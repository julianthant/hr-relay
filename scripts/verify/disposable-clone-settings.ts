import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { dirname, join, relative, resolve as resolvePath } from "node:path";
import { resolveConfigWithProvenance } from "../../src/backend/app/config/resolve.js";
import { within } from "../../src/backend/app/config/launch-workspace.js";
import { executeSettingsCommand } from "../../src/backend/runs/commands/settings-command.js";
import { createSettingsApplicationExecutor } from "../../src/backend/runs/commands/settings-service.js";
import { activeSettingsConfig, readBootSettings } from "../../src/backend/runtime/settings/settings-runtime.js";
import type { RuntimeAdmission } from "../../src/backend/storage/admission/admission.js";
import { noSymlinkAncestry } from "../../src/backend/storage/configuration/credential-safe-file.js";
import { createCredentialStore } from "../../src/backend/storage/configuration/credential-store.js";
import { assertRetainedProfileBrowserRoot } from "../../src/backend/storage/maintenance/profile-custody.js";
import { AuthorityDatabase } from "../../src/backend/storage/sqlite/authority-database.js";
import type { AuthorityRepositories } from "../../src/backend/storage/sqlite/authority-repositories.js";
import { verifyStoppedBackupManifestAtPath } from "../../src/backend/storage/sqlite/backup-service.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, deriveAuthorityUpgradePlanDigest } from "../../src/backend/storage/sqlite/migrations.js";
import { hasUnprovedSourceClosure } from "../../src/backend/storage/source-closure.js";
import type { AuthorityForwardUpgradeRecord } from "../../src/models/config/authority.js";
import type { CredentialStore } from "../../src/models/config/credential-store.js";
import type { HostConfigFacts } from "../../src/models/config/host-display.js";
import { deriveSettingsPatchFingerprint, mergeSettingsPatch, SettingsPatchSchema, type SettingsFileRecord, type SettingsPatch } from "../../src/models/config/settings.js";
import { systemIdFactory } from "../../src/rules/identity/identifiers.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../src/rules/identity/ids.js";
import { authorityUpgradeJournalOf } from "../../src/rules/storage/upgrade-journal.js";
import { systemClock } from "../../src/rules/time/clock.js";

const SAVED_PATHS = ["reportsDir", "downloadsDir", "onboardingDocsDir", "i9CheckTrackerPath", "duoExtensionDir"] as const;

type CloneSettings = Readonly<{
  authority: AuthorityDatabase;
  workspace: string;
  owner: string;
  saved: SettingsFileRecord;
  patch: SettingsPatch | undefined;
  resolve: (settings: unknown) => ReturnType<typeof resolveConfigWithProvenance>;
}>;

function assertCloneAdmission(repositories: AuthorityRepositories, owner: string): void {
  const admission = repositories.runs.admission();
  if (admission.state === "draining" && admission.hold !== "shutdown") throw new Error(`${owner}-admission-held`);
}

function admitCloneSettings({ workspace, owner, saved, patch, resolve }: CloneSettings, repositories: AuthorityRepositories) {
  assertCloneAdmission(repositories, owner);
  const resolved = resolve(patch === undefined ? saved.settings : mergeSettingsPatch(saved.settings, patch));
  const installationSupplied = resolved.provenance["paths.duoExtensionDir"] === "default" ? "duoExtensionDir" : undefined;
  if (Object.entries(resolved.config.paths).some(([key, location]) => key !== installationSupplied && !within(workspace, location))) {
    throw new Error(`${owner}-external-settings-path-refused`);
  }
  return resolved;
}

function activateCloneSnapshot({ saved }: CloneSettings, repositories: AuthorityRepositories, resolved: ReturnType<typeof admitCloneSettings>): void {
  const { config, fingerprint, provenance, preferences, preferencesFingerprint } = resolved;
  const configSnapshotId = randomUUID(), at = systemClock.now().toISOString();
  repositories.configSnapshots.insert({ configSnapshotId, revision: saved.revision, config, fingerprint, provenance, preferences,
    preferencesFingerprint, capturedAt: at, capturedBy: LOCAL_OPERATOR_ACTOR_ID });
  repositories.runtimeConfig.activate({ settingsRevision: saved.revision, settingsFingerprint: saved.settingsFingerprint,
    configSnapshotId, configFingerprint: fingerprint, activatedAt: at });
}

function clearSavedPaths({ authority, owner, saved, patch, resolve }: CloneSettings, credentials: CredentialStore): void {
  if (patch === undefined) return;
  const applied = executeSettingsCommand({ authority, settings: createSettingsApplicationExecutor(resolve, credentials), clock: systemClock, ids: systemIdFactory }, {
    commandId: randomUUID(), requestedAt: systemClock.now().toISOString(), requestedBy: LOCAL_OPERATOR_ACTOR_ID,
    source: "settings-surface", family: "settings", type: "apply-settings", target: { expectedRevision: saved.revision },
    payload: { settingsSchemaHash: saved.settingsSchemaHash, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch },
  });
  if (applied.state !== "applied") throw new Error(`${owner}-clone-path-reset-refused`, { cause: new Error(applied.state) });
}

type CloneTarget = Readonly<{ person: RuntimeAdmission; workspace: string; host: HostConfigFacts; owner: string }>;

function withCloneAuthority<Result>({ person, workspace, host, owner }: CloneTarget,
  work: (clone: Pick<CloneSettings, "authority" | "workspace" | "owner" | "resolve">, credentials: CredentialStore) => Result): Result {
  const pair = { stateRoot: person.stateRoot, artifactRoot: person.artifactRoot };
  if (!Object.values(pair).every(root => within(workspace, root))) throw new Error(`${owner}-clone-root-refused`);
  const credentials = createCredentialStore({ admission: person, stateRoot: person.stateRoot });
  const authority = AuthorityDatabase.open(person, { path: join(person.stateRoot, "state.db"), busyTimeoutMs: 5000, migrationOwner: `${owner}-clone` },
    { clock: systemClock, credentials });
  try {
    return work({ authority, workspace, owner, resolve: settings => resolveConfigWithProvenance(settings, host, systemClock, pair) }, credentials);
  } finally { authority.close(); }
}

function outsideSavedPaths(saved: SettingsFileRecord, workspace: string) {
  return SAVED_PATHS.filter(key => {
    const location = saved.settings.paths?.[key];
    return location !== undefined && !within(workspace, location);
  });
}

export function rebaseCloneSettings(target: CloneTarget, check?: typeof checkCopyPaths): readonly string[] {
  return withCloneAuthority(target, (opened, credentials) => {
    const { authority, workspace, owner } = opened;
    const saved = readBootSettings(authority.authority);
    const outside = outsideSavedPaths(saved, workspace);
    const patch = outside.length > 0 ? SettingsPatchSchema.parse(Object.fromEntries(outside.map(key => [`paths.${key}`, { clear: true }]))) : undefined;
    const clone = { ...opened, saved, patch };
    authority.withAuthorityTransaction(repositories => {
      if (repositories.runtimeConfig.get() === undefined) throw new Error(`${owner}-active-settings-required`);
      if (check !== undefined) repositories.runtimeConfig.requireSettingsCurrent();
      const resolved = admitCloneSettings(clone, repositories);
      check?.(resolved, owner);
      activateCloneSnapshot(clone, repositories, resolved);
      clearSavedPaths(clone, credentials);
    });
    return outside;
  });
}

function checkCopyPaths(resolved: ReturnType<typeof admitCloneSettings>, owner: string, person?: RuntimeAdmission): void {
  try {
    for (const key of SAVED_PATHS) {
      if (key === "duoExtensionDir" && resolved.provenance["paths.duoExtensionDir"] === "default") continue;
      const path = resolved.config.paths[key];
      if (resolvePath(path) !== path || (process.platform !== "win32" && path.includes("\\"))) throw new Error("noncanonical-copy-path");
      if (key !== "i9CheckTrackerPath") {
        noSymlinkAncestry(path, new Map());
        continue;
      }
      if (!noSymlinkAncestry(dirname(path), new Map())) continue;
      const file = lstatSync(path, { throwIfNoEntry: false });
      if (file && (!file.isFile() || file.nlink !== 1)) throw new Error("invalid-copy-tracker");
    }
    if (person !== undefined) assertRetainedProfileBrowserRoot(person, resolved.config.paths.browserProfileRoot);
  } catch (cause) {
    throw new Error(`${owner}-external-settings-path-refused`, { cause });
  }
}

type CopiedTarget = CloneTarget & Readonly<{ sourceWorkspace: string }>;

function copiedBrowserRoot({ sourceWorkspace, workspace, person }: CopiedTarget): string {
  return join(sourceWorkspace, relative(workspace, person.stateRoot), "browsers");
}

function copyUpgradeRecord(target: CopiedTarget): AuthorityForwardUpgradeRecord | undefined {
  return withCloneAuthority(target, ({ authority, workspace }) => authority.withAuthorityReadSnapshot(() => {
    const repositories = authority.authority;
    assertCloneAdmission(repositories, target.owner);
    if (outsideSavedPaths(readBootSettings(repositories), workspace).length === 0 || repositories.runtimeConfig.get() === undefined
      || activeSettingsConfig(repositories).paths.browserProfileRoot !== copiedBrowserRoot(target)) return undefined;
    const journal = authorityUpgradeJournalOf(authority.custody.readProfileResourceCustody().upgrades);
    const record = journal.journal === "settled" ? journal.latestForward : undefined;
    if (record?.toSchemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION) return undefined;
    return dirname(record.backup.manifestPath) === join(target.person.stateRoot, "backups", "authority") ? record : undefined;
  }));
}

function verifyUpgradeBackup({ person, owner }: CloneTarget, record: AuthorityForwardUpgradeRecord): void {
  const { backup, fromSchemaVersion, planDigest, upgradeId } = record;
  try {
    if (!noSymlinkAncestry(dirname(backup.manifestPath), new Map())) throw new Error("copy-upgrade-backup-directory-missing");
    const { manifest } = verifyStoppedBackupManifestAtPath(person, backup.manifestPath);
    if (manifest.sha256 !== backup.sha256 || manifest.authorityGeneration !== backup.authorityGeneration
      || manifest.schemaVersion !== fromSchemaVersion || manifest.authorityContentFingerprint !== upgradeId
      || planDigest !== deriveAuthorityUpgradePlanDigest(fromSchemaVersion, upgradeId)) throw new Error("copy-upgrade-backup-mismatch");
  } catch (cause) {
    if (hasUnprovedSourceClosure(cause)) throw cause;
    throw new Error(`${owner}-upgrade-backup-unverified`, { cause });
  }
}

export function rebaseUpgradedCopy(target: CopiedTarget): readonly string[] {
  const record = copyUpgradeRecord(target);
  if (record === undefined) return [];
  verifyUpgradeBackup(target, record);
  return rebaseCloneSettings(target, (resolved, owner) => checkCopyPaths(resolved, owner, target.person));
}

export function adoptCopiedBrowserRoot(target: CopiedTarget): boolean {
  const copied = copiedBrowserRoot(target);
  return withCloneAuthority(target, opened => opened.authority.withAuthorityTransaction(repositories => {
    const clone = { ...opened, saved: readBootSettings(repositories), patch: undefined };
    const resolved = admitCloneSettings(clone, repositories);
    checkCopyPaths(resolved, target.owner);
    if (repositories.runtimeConfig.get() === undefined) return false;
    if (activeSettingsConfig(repositories).paths.browserProfileRoot !== copied) return false;
    activateCloneSnapshot(clone, repositories, resolved);
    return true;
  }));
}
