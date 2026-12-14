import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { prepareStoppedBackupClosure } from "../../../../src/backend/storage/maintenance/profile-inventory.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { type BoundProfileStorageFixture, createBoundProfileFixture, withOfflineMaintenance } from "../admission-fixture.js";
import { mkdirSync, readFileSync, readdirSync, lstatSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type Clock, manualClock } from "../../../../src/rules/time/clock.js";
import { createHash } from "node:crypto";
import { SQLITE_MIGRATIONS, AUTHORITY_APPLICATION_ID } from "../../../../src/backend/storage/sqlite/migrations.js";
import { backupStoppedAuthority, upgradeStorage } from "../../../../src/backend/storage/maintenance/upgrade.js";

function applyRecoveryMigrations({ database, version }: { database: DatabaseSync; version: number }) {
  for (const migration of SQLITE_MIGRATIONS.filter(row => row.version <= Math.min(version, 7))) {
    for (const statement of migration.statements) database.exec(statement);
  }
}

function seedRecoveryDatabase({ fixture, version, clock }: { fixture: BoundProfileStorageFixture; version: number; clock: Clock }) {
  const database = new DatabaseSync(fixture.path);
  try {
    applyRecoveryMigrations({ database, version });
    if (version >= 7) database.prepare("INSERT INTO database_states(id,schema_version,authority_generation,updated_at,search_generation,search_state,installation_id,profile_id) VALUES(1,?,7,?,NULL,'unbuilt',?,?)")
      .run(version, clock.now().toISOString(), fixture.admission.profileBinding.installationId, fixture.admission.profileBinding.profileId);
    else database.prepare("INSERT INTO database_states(id,schema_version,authority_generation,updated_at,search_generation,search_state) VALUES(1,?,7,?,NULL,'unbuilt')").run(version, clock.now().toISOString());
    database.exec(`PRAGMA user_version=${String(version)}; PRAGMA application_id=${String(AUTHORITY_APPLICATION_ID)}`);
  } finally { database.close(); }
}

export async function storageRecoveryFixture(version = 0) {
  const fixture = await createBoundProfileFixture({ pending: "storage" });
  const root = fixture.stateRoot, path = fixture.path;
  const clock = manualClock(new Date("2026-09-10T20:00:00Z"));
  if (version > 0) seedRecoveryDatabase({ fixture, version, clock });
  const input = { stateRoot: root, processLockRoot: join(fixture.workspace, rebuildRuntimeIsolation.processLockRoot), environmentFile: join(root, ".env"), plan: false };
  return { root, path, clock, input, get admission() { return fixture.admission; },
    backup: () => withOfflineMaintenance(fixture.admission, operation => prepareStoppedBackupClosure(profileBrowserClosure, fixture.admission,
      operation, { clock, processLockRoot: input.processLockRoot }).then(closure => backupStoppedAuthority(closure, fixture.admission,
      { stateRoot: root, clock, processLockRoot: input.processLockRoot, restore: operation, trigger: "schema-migration" }))),
    run: (plan = false) => withOfflineMaintenance(fixture.admission, operation => upgradeStorage(profileBrowserClosure, fixture.admission, { ...input, plan }, { clock, restore: operation })),
    dispose: async () => await fixture.close() };
}

function visitStorage(rows: Record<string, string>, path: string, prefix: string) {
  for (const name of readdirSync(path).sort()) {
    const child = join(path, name), key = `${prefix}${name}`, stat = lstatSync(child);
    if (stat.isSymbolicLink()) rows[key] = `symlink:${readlinkSync(child)}`;
    else if (stat.isDirectory()) visitStorage(rows, child, `${key}/`);
    else rows[key] = createHash("sha256").update(readFileSync(child)).digest("hex");
  }
}

export function storageTree(root: string): Record<string, string> {
  const rows: Record<string, string> = {};
  visitStorage(rows, root, "");
  return rows;
}
export function credentialTrap(root: string): void {
  mkdirSync(join(root, "credentials"), { recursive: true });

  mkdirSync(join(root, "credentials", "protected.json"));
}
