import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { vi } from "vitest";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { executeSettingsCommand } from "../../../../src/backend/runs/commands/settings-command.js";
import { createSettingsApplicationExecutor } from "../../../../src/backend/runs/commands/settings-service.js";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { activeSettingsConfig, readBootSettings } from "../../../../src/backend/runtime/settings/settings-runtime.js";
import type { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { startupStandingsFor } from "../../../../src/backend/storage/maintenance/startup-standing.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { parseBackupManifestFile, verifyStoppedBackupManifestAtPath } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import { derivePersistedSettingsFingerprint, deriveSettingsPatchFingerprint, initialSettingsFileRecord, mergeSettingsPatch, SettingsPatchSchema } from "../../../../src/models/config/settings.js";
import type { ProfileRegistryDocument as Registry } from "../../../../src/models/profiles/profile.js";
import { systemIdFactory } from "../../../../src/rules/identity/identifiers.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { testRunService } from "../../fixtures/run-lifecycle-fixtures.js";
import { prepareUnenrolledPredecessor, type BoundProfileStorageFixture } from "../admission-fixture.js";
import { createProfileFixtureCredentials } from "../synthetic-database-admission.js";
import { runRecordOf } from "./dashboard-run-seeds.js";

const other = (registry: Registry) => ({ ...registry.profiles[0], profileId: randomUUID() });
export const ineligible: readonly (readonly [string, (registry: Registry) => Partial<Registry>, string])[] = [
  ["the selected person is one of two", registry => ({ profiles: [...registry.profiles, other(registry)] }), "PROFILE_MULTIPLE_PEOPLE"],
  ["two people are ready and none is selected", registry => ({ profiles: [other(registry), ...registry.profiles], activeProfileId: null }), "PROFILE_MULTIPLE_PEOPLE"],
  ["the selection names someone else", () => ({ activeProfileId: randomUUID() }), "PROFILE_TRANSITION_BLOCKED"],
  ["the only person was wiped", registry => ({ profiles: registry.profiles.map(row => ({ ...row, credentialState: "wiped" })) }), "PROFILE_AUTHORITY_UNAVAILABLE"],
];

const host = hostConfigFacts({});

function openSettings(person: RuntimeAdmission) {
  const credentials = createProfileFixtureCredentials(person);
  const authority = AuthorityDatabase.open(person, { path: join(person.stateRoot, "state.db"), busyTimeoutMs: 5000, migrationOwner: "clone-settings-test" },
    { clock: systemClock, credentials });
  const resolve = (settings: unknown) => resolveConfigWithProvenance(settings, host, systemClock,
    { stateRoot: person.stateRoot, artifactRoot: person.artifactRoot });
  return { authority, credentials, resolve };
}

export function saveSettings(person: RuntimeAdmission, paths: Readonly<Record<string, string>>): void {
  const { authority, credentials, resolve } = openSettings(person);
  try {
    const saved = authority.withAuthorityTransaction(repositories => {
      const current = readBootSettings(repositories);
      if (repositories.runtimeConfig.get() === undefined) {
        const { config, fingerprint, provenance, preferences, preferencesFingerprint } = resolve(current.settings);
        repositories.runtimeConfig.initialize({ configSnapshotId: randomUUID(), revision: current.revision, config, fingerprint, provenance,
          preferences, preferencesFingerprint, capturedAt: systemClock.now().toISOString(), capturedBy: LOCAL_OPERATOR_ACTOR_ID });
      }
      return current;
    });
    if (Object.keys(paths).length === 0) return;
    const patch = SettingsPatchSchema.parse(Object.fromEntries(Object.entries(paths).map(([key, set]) => [`paths.${key}`, { set }])));
    const applied = executeSettingsCommand({ authority, settings: createSettingsApplicationExecutor(resolve, credentials), clock: systemClock, ids: systemIdFactory }, {
      commandId: randomUUID(), requestedAt: systemClock.now().toISOString(), requestedBy: LOCAL_OPERATOR_ACTOR_ID,
      source: "settings-surface", family: "settings", type: "apply-settings", target: { expectedRevision: saved.revision },
      payload: { settingsSchemaHash: saved.settingsSchemaHash, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch },
    });
    assert.equal(applied.state, "applied");
  } finally { authority.close(); }
}

function savePendingRestart(person: RuntimeAdmission): void {
  const { authority, credentials, resolve } = openSettings(person);
  try {
    const saved = readBootSettings(authority.authority);
    const patch = SettingsPatchSchema.parse({ "timeouts.taskMs": { set: 90_000 } });
    const settings = mergeSettingsPatch(saved.settings, patch);
    const settingsFingerprint = derivePersistedSettingsFingerprint(settings);
    const executor = createSettingsApplicationExecutor(resolve, credentials);
    const applied = executeSettingsCommand({ authority, clock: systemClock, ids: systemIdFactory, settings: {
      ...executor, applyOrdinary: () => ({ state: "applied", revision: saved.revision + 1, settings, settingsFingerprint, restartRequired: true }),
    } }, {
      commandId: randomUUID(), requestedAt: systemClock.now().toISOString(), requestedBy: LOCAL_OPERATOR_ACTOR_ID,
      source: "settings-surface", family: "settings", type: "apply-settings", target: { expectedRevision: saved.revision },
      payload: { settingsSchemaHash: saved.settingsSchemaHash, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch },
    });
    assert.ok(applied.state === "applied" && applied.restartRequired);
    assert.equal(authority.authority.runtimeConfig.get()?.settingsRevision, saved.revision);
    assert.equal(readBootSettings(authority.authority).revision, saved.revision + 1);
  } finally { authority.close(); }
}

export function staleBinding(person: RuntimeAdmission, field: "revision" | "fingerprint" | "pending restart"): void {
  if (field === "pending restart") return savePendingRestart(person);
  const { authority } = openSettings(person);
  try {
    authority.withAuthorityTransaction(({ runtimeConfig }) => {
      runtimeConfig.requireSettingsCurrent();
      const active = runtimeConfig.get(), initial = initialSettingsFileRecord();
      assert.ok(active);
      const { configSnapshotId, configFingerprint, activatedAt, settingsRevision, settingsFingerprint } = active;
      assert.notEqual(settingsRevision, initial.revision);
      assert.notEqual(settingsFingerprint, initial.settingsFingerprint);
      runtimeConfig.activate({ configSnapshotId, configFingerprint, activatedAt,
        settingsRevision: field === "revision" ? initial.revision : settingsRevision,
        settingsFingerprint: field === "fingerprint" ? initial.settingsFingerprint : settingsFingerprint });
    });
  } finally { authority.close(); }
}

export function queueCopiedRuns(person: RuntimeAdmission): void {
  const { authority } = openSettings(person);
  try {
    const active = authority.authority.runtimeConfig.get();
    assert.ok(active);
    const { configSnapshotId, configFingerprint } = active;
    const [queued, paused] = [1, 2].map(seed => runRecordOf({ seed, dryRun: true, enqueuedAt: systemClock.now().toISOString() }))
      .map(run => ({ ...run, envelope: { ...run.envelope, configSnapshotId, configFingerprint } }));
    for (const run of [queued, paused]) authority.authority.runs.enqueue(run);
    requireLifecycleApplied(testRunService(authority, systemClock).pause({ commandId: randomUUID(), runId: paused.envelope.runId,
      expectedVersion: paused.version, origin: "shutdown" }));
  } finally { authority.close(); }
}

export function holdAdmission(person: RuntimeAdmission, reason: "shutdown" | "update" | "logout" = "shutdown"): void {
  const { authority } = openSettings(person);
  try {
    authority.withAuthorityTransaction(repositories => {
      const active = repositories.runtimeConfig.get();
      assert.ok(active);
      repositories.runs.holdAdmission({ commandId: randomUUID(), runtimeGeneration: active.generation, reason });
    });
  } finally { authority.close(); }
}

function currentHistory(repositories: AuthorityRepositories) {
  const current = repositories.settingsCurrent.get();
  return current && {
    current,
    command: repositories.commands.getSettingsHistory(current.commandId),
    audit: repositories.commandAudits.findSettingsHistory(current.commandId),
  };
}

export function activeState(person: RuntimeAdmission, original?: ReturnType<typeof currentHistory>, scope: "probe" | "restart" = "probe") {
  const { authority } = openSettings(person);
  try {
    return authority.withAuthorityReadSnapshot(() => {
      const saved = readBootSettings(authority.authority);
      const history = currentHistory(authority.authority);
      if (original) {
        const { commandId } = original.current;
        assert.deepEqual(authority.authority.commands.getSettingsHistory(commandId), original.command);
        assert.deepEqual(authority.authority.commandAudits.findSettingsHistory(commandId), original.audit);
      }
      return { changeLogSeq: scope === "probe" ? authority.changes.capturedChangeKey().changeLogSeq : undefined,
        history, paths: activeSettingsConfig(authority.authority).paths, saved: saved.settings, revision: saved.revision,
        active: authority.authority.runtimeConfig.get(), admission: authority.authority.runs.admission(),
        upgrades: authority.custody.readProfileResourceCustody().upgrades, runs: authority.authority.runs.listNonTerminal() };
    });
  } finally { authority.close(); }
}

function countAttempts(repositories: AuthorityRepositories, attempts: { inserts: number; activations: number; commands: number; audits: number }): AuthorityRepositories {
  const { configSnapshots, runtimeConfig, commands, commandAudits } = repositories;
  return {
    ...repositories,
    commands: {
      ...commands,
      insert(input, parentCommandId) {
        attempts.commands++;
        return commands.insert(input, parentCommandId);
      },
    },
    commandAudits: {
      ...commandAudits,
      insert(input) {
        attempts.audits++;
        return commandAudits.insert(input);
      },
    },
    configSnapshots: {
      ...configSnapshots,
      insert(input) {
        attempts.inserts++;
        return configSnapshots.insert(input);
      },
    },
    runtimeConfig: {
      ...runtimeConfig,
      activate(input) {
        attempts.activations++;
        return runtimeConfig.activate(input);
      },
    },
  };
}

export function assertSettingsWrites(adopt: () => void, snapshots: number, audits: number): void {
  const attempts = { inserts: 0, activations: 0, commands: 0, audits: 0 };
  const open = AuthorityDatabase.open.bind(AuthorityDatabase);
  using _opening = vi.spyOn(AuthorityDatabase, "open").mockImplementation((...args) => {
    const database = open(...args);
    const transaction = database.withAuthorityTransaction.bind(database);
    database.withAuthorityTransaction = work => transaction(repositories => work(countAttempts(repositories, attempts)));
    return database;
  });
  try { adopt(); }
  finally { assert.deepEqual(attempts, { inserts: snapshots, activations: snapshots, commands: audits, audits }); }
}

type Execute = (path: string, sql: string) => void;

export function prepareSchema65(source: BoundProfileStorageFixture, execute: Execute): void {
  prepareUnenrolledPredecessor(source.machine, source.admission.profileBinding.profileId);
  execute(source.path, `BEGIN EXCLUSIVE;
    DROP INDEX commands_target_write_attempt_idx;
    UPDATE database_states SET schema_version=65;
    PRAGMA user_version=65;
    COMMIT`);
}

export function replaceUpgradeBackup(person: RuntimeAdmission, execute: Execute) {
  const record = activeState(person).upgrades.at(-1);
  assert.ok(record?.phase === "settled");
  const { manifestPath } = record.backup;
  assert.equal(dirname(manifestPath), join(person.stateRoot, "backups", "authority"));
  const manifest = parseBackupManifestFile(manifestPath), backupPath = join(dirname(manifestPath), manifest.backupFileName);
  const original = readFileSync(backupPath), metadata = readFileSync(manifestPath);
  assert.equal(manifest.sha256, record.backup.sha256);
  execute(backupPath, `PRAGMA user_version=${String(manifest.schemaVersion)}`);
  const sha256 = createHash("sha256").update(readFileSync(backupPath)).digest("hex");
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, sha256 }));
  const verified = verifyStoppedBackupManifestAtPath(person, manifestPath);
  assert.notEqual(verified.manifest.sha256, record.backup.sha256);
  return () => {
    writeFileSync(backupPath, original);
    writeFileSync(manifestPath, metadata);
  };
}

export function withPerson<Result>(machine: RuntimeAdmission, profileId: string, work: (person: RuntimeAdmission) => Result): Result {
  const person = machine.profiles.admitProfile(profileId);
  try { return work(person); }
  finally { person.release(); }
}

export function upgradeBackup(machine: RuntimeAdmission, profileId: string) {
  const directory = join(withPerson(machine, profileId, person => person.stateRoot), "backups", "authority");
  const backups = readdirSync(directory).filter(name => name.endsWith(".manifest.json")).map(name => {
    const manifestPath = join(directory, name), { schemaVersion, backupFileName } = parseBackupManifestFile(manifestPath);
    return { manifestPath, schemaVersion, backupPath: join(directory, backupFileName) };
  }).filter(backup => backup.schemaVersion === 65);
  assert.equal(backups.length, 1);
  return backups[0];
}

export const savedPaths = ["reportsDir", "downloadsDir", "onboardingDocsDir", "i9CheckTrackerPath", "duoExtensionDir"] as const;
export type SavedPath = typeof savedPaths[number];
export const syntheticManifest = JSON.stringify({ manifest_version: 3, name: "synthetic" });
export function outsideSettings(directory: string, keys: readonly SavedPath[]) {
  mkdirSync(directory, { mode: 0o700 });
  const paths: Partial<Record<SavedPath, string>> = {};
  for (const key of keys) {
    const target = join(directory, key === "i9CheckTrackerPath" ? "tracker.xlsx" : key);
    paths[key] = target;
    if (key === "i9CheckTrackerPath") writeFileSync(target, "original");
    else mkdirSync(target, { mode: 0o700 });
    if (key === "duoExtensionDir") writeFileSync(join(target, "workflow-manifest.json"), syntheticManifest, { mode: 0o600 });
  }
  return paths;
}

export type Gate = Readonly<{ tracker?: boolean; when: string; refusal: string | undefined; close: (copied: Readonly<{ machine: RuntimeAdmission; profileId: string; root: string }>) => () => void }>;
export function changeStanding(change: (standings: ReturnType<typeof startupStandingsFor>, profileId: string) => void): Gate["close"] {
  return ({ machine, profileId }) => {
    const standings = startupStandingsFor(machine.lifetime), standing = standings.get(profileId);
    assert.ok(standing);
    assert.equal(standing.standing, "open");
    change(standings, profileId);
    return () => { standings.set(profileId, standing); };
  };
}

export const browserRootGates = ["file", "symlink"].map<Gate>(kind => ({
  when: `the destination browser folder is replaced by a ${kind}`,
  refusal: "copy-signin-external-settings-path-refused",
  close({ machine, profileId, root }) {
    const path = withPerson(machine, profileId, person => join(person.stateRoot, "browsers"));
    const original = join(root, "original-browsers");
    mkdirSync(path, { recursive: true, mode: 0o700 });
    renameSync(path, original);
    if (kind === "file") writeFileSync(path, "replacement");
    else symlinkSync(original, path, "junction");
    return () => {
      rmSync(path);
      renameSync(original, path);
    };
  },
}));
