import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach } from "vitest";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import type { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/index.js";
import { initialSettingsFileRecord } from "../../../../src/models/config/settings.js";
import { ConfigSnapshotRecordSchema } from "../../../../src/models/config/snapshot.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { AuthorityDatabase as FixtureAuthorityDatabase } from "../../../support/helpers/synthetic-database-admission.js";
import { releaseSeededWriteOwners } from "../../../support/helpers/timeline-write-fixture.js";
import { CLOCK, fixtureFor, profiles, timelineFixtureOwners, timelineFixturePaths } from "./storage-recovery-state.js";
import { seedTerminalAuthority } from "./storage-recovery-terminal.js";
import { createImportedTimelineFixtureWriter, emitQueuedSpan } from "./storage-recovery-timeline.js";

const roots: string[] = [];
const initialGenerations = new Map<string, number>();
const databases: AuthorityDatabase[] = [];
const AFTER_NOW = "2026-07-31T17:01:00.000Z";

type AuthorityTemplate = {
  readonly profile: Awaited<ReturnType<typeof createBoundProfileFixture>>;
  readonly snapshotRoot: string;
  readonly generation: number;
};
const authorityTemplates = new Map<"global" | "profile", AuthorityTemplate>();
const templateRoots = new Set<string>();
const heldTemplates = new Set<"global" | "profile">();

async function openInitializedProfile(configScope: "global" | "profile") {
  const profile = await createBoundProfileFixture();
  const database = FixtureAuthorityDatabase.open(databaseOptions(profile.path), { clock: CLOCK });
  try {
    const resolved = configScope === "profile" ? resolveConfigWithProvenance(initialSettingsFileRecord().settings,
      { primaryDisplay: null }, CLOCK, { stateRoot: profile.stateRoot, artifactRoot: profile.admission.artifactRoot }) : undefined;
    const snapshot = resolved === undefined ? CONFIG_SNAPSHOT : ConfigSnapshotRecordSchema.parse({
      ...CONFIG_SNAPSHOT, config: resolved.config, fingerprint: resolved.fingerprint, provenance: resolved.provenance,
    });
    if (database.authority.runtimeConfig.get() === undefined) database.authority.runtimeConfig.initialize(snapshot);
    return { profile, generation: database.getMeta().authorityGeneration };
  } finally { database.close(); }
}

function rememberProfile(profile: Awaited<ReturnType<typeof createBoundProfileFixture>>, generation: number): string {
  profiles.set(profile.stateRoot, profile);
  roots.push(profile.workspace);
  admissions.set(profile.stateRoot, profile.admission);
  initialGenerations.set(profile.stateRoot, generation);
  return profile.stateRoot;
}

function restoreWorkspace(live: string, snapshot: string): void {
  const extras = new Set(readdirSync(live));
  for (const name of readdirSync(snapshot)) {
    extras.delete(name);
    const from = join(snapshot, name), to = join(live, name);
    if (statSync(from).isDirectory()) {
      if (!existsSync(to)) mkdirSync(to);
      restoreWorkspace(to, from);
    } else writeFileSync(to, readFileSync(from));
  }
  for (const name of extras) rmSync(join(live, name), { recursive: true, force: true });
}

function adoptAuthorityRoot(template: AuthorityTemplate): string {
  restoreWorkspace(template.profile.workspace, template.snapshotRoot);
  template.profile.renewAfterRestore();
  return rememberProfile(template.profile, template.generation);
}

async function testRoot(configScope: "global" | "profile" = "global"): Promise<string> {
  if (!heldTemplates.has(configScope)) {
    let template = authorityTemplates.get(configScope);
    if (template === undefined) {
      const created = await openInitializedProfile(configScope);
      const snapshotRoot = mkdtempSync(join(tmpdir(), "authority-template-"));
      cpSync(created.profile.workspace, snapshotRoot, { recursive: true });
      template = { profile: created.profile, snapshotRoot, generation: created.generation };
      authorityTemplates.set(configScope, template);
      templateRoots.add(template.profile.stateRoot);
    }
    heldTemplates.add(configScope);
    return adoptAuthorityRoot(template);
  }
  const disposable = await openInitializedProfile(configScope);
  return rememberProfile(disposable.profile, disposable.generation);
}
function baselineGeneration(path: string): number {
  const generation = initialGenerations.get(fixtureFor(path).stateRoot);
  assert.ok(generation !== undefined);
  return generation;
}

function discardTemplate(stateRoot: string): void {
  if (!templateRoots.delete(stateRoot)) return;
  for (const [scope, template] of authorityTemplates) {
    if (template.profile.stateRoot === stateRoot) {
      rmSync(template.snapshotRoot, { recursive: true, force: true });
      authorityTemplates.delete(scope);
    }
  }
}

function databaseOptions(path: string) {
  return { path, busyTimeoutMs: 100, migrationOwner: "storage-recovery-test" };
}

const admissions = new Map<string, RuntimeAdmission>();
function admissionFor(path: string): RuntimeAdmission {
  const held = [...admissions.entries()].find(([root]) => path === root || path.startsWith(root + "/"))?.[1];
  if (held === undefined) throw new Error("fixture authority has no held native installation owner");
  return held;
}

function openDatabase(path: string): AuthorityDatabase {
  timelineFixturePaths.set(resolve(dirname(path)), path);
  const database = FixtureAuthorityDatabase.open(databaseOptions(path), { clock: CLOCK });
  databases.push(database);
  timelineFixtureOwners.set(resolve(dirname(path)),database);
  if (database.authority.runtimeConfig.get() === undefined) database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  return database;
}

function restoreMissingTriggers(raw: DatabaseSync, triggers: ReturnType<ReturnType<DatabaseSync["prepare"]>["all"]>): void {
  for (const trigger of triggers) {
    assert.equal(typeof trigger.name,"string"); assert.equal(typeof trigger.sql,"string");
    if(raw.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name=?").get(String(trigger.name)) === undefined) {
      raw.exec(String(trigger.sql));
    }
  }
}

function backupDirectory(root: string): string {
  return join(root, "backups", "authority");
}

function manifestPaths(directory: string): string[] {
  return readdirSync(directory)
    .filter((name) => name.endsWith(".manifest.json"))
    .sort()
    .map((name) => join(directory, name));
}

async function createBackup(database: AuthorityDatabase, directory: string) {
  const service = new AuthorityBackupService(admissionFor(directory), database.backup, { directory }, CLOCK);
  const report = await service.request({
    trigger: "schema-migration",
    requiredGeneration: database.getMeta().authorityGeneration,
  });
  const paths = manifestPaths(directory);
  assert.equal(paths.length, report.manifests.length);
  return { report, manifestPath: paths.at(-1) ?? "" };
}

afterEach(async () => {
  timelineFixturePaths.clear();
  timelineFixtureOwners.clear();
  for (const database of databases.splice(0)) {
    try { releaseSeededWriteOwners(database, CLOCK.now().toISOString()); }
    catch (error) { if (!(error instanceof Error) || error.message !== "database is not open") throw error; }
    database.close();
  }
  admissions.clear();
  for (const template of [...authorityTemplates.values()]) {
    try {
      restoreWorkspace(template.profile.workspace, template.snapshotRoot);
      try { template.profile.admission.assertProfileRuntime(); }
      catch { template.profile.renewAfterRestore(); }
      template.profile.admission.assertProfileRuntime();
    } catch { discardTemplate(template.profile.stateRoot); }
  }
  for (const profile of profiles.values()) {
    if (!templateRoots.has(profile.stateRoot)) await profile.close();
  }
  profiles.clear(); initialGenerations.clear(); roots.splice(0);
  heldTemplates.clear();
});

afterAll(async () => {
  for (const template of authorityTemplates.values()) {
    await template.profile.close();
    rmSync(template.snapshotRoot, { recursive: true, force: true });
  }
  authorityTemplates.clear();
  templateRoots.clear();
});

export {
  admissionFor,
  admissions,
  AFTER_NOW,
  backupDirectory,
  baselineGeneration,
  CLOCK,
  createBackup,
  createImportedTimelineFixtureWriter,
  databaseOptions,
  emitQueuedSpan,
  fixtureFor,
  manifestPaths,
  openDatabase,
  restoreMissingTriggers,
  seedTerminalAuthority,
  testRoot,
};
