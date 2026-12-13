import { takeStoppedProfileBackupFixture } from "../../../support/helpers/storage/backup-fixtures.js";
import { restoreNewestPersonBackup } from "../../../../src/backend/app/composition/startup-person-stores.js";
import type { createSettingsAuthorityTestWorld } from "../../../support/helpers/backend/settings-authority-world.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join as join_m0 } from "node:path";
import { composeStorageCommand as composeStorageCommand_m0 } from "../../../../src/backend/transports/cli/storage-command.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { createCredentialSecretSource } from "../../../../src/backend/runtime/settings/settings-runtime.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { requireSecret } from "../../../../src/models/config/secrets.js";
import { SETTINGS_SCHEMA_HASH, deriveSettingsPatchFingerprint } from "../../../../src/models/config/settings.js";
import { readFileSync, readdirSync } from "node:fs";

function ordinary(expectedRevision = 1) {
  const patch = { "concurrency.defaultWorkers": { set: 3 } };
  return { family: "settings", type: "apply-settings", commandId: randomUUID(), requestedAt: "2026-09-06T12:00:00.000Z", requestedBy: "local-operator", source: "settings-surface",
    target: { expectedRevision }, payload: { settingsSchemaHash: SETTINGS_SCHEMA_HASH, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch } };
}

export async function assertAuditRetry({ databases, fixture, protectedCommand, failAudit }: ReturnType<typeof createSettingsAuthorityTestWorld>) {
  const f = await fixture(undefined, true); const revision = f.store.read().revision; const request = protectedCommand(revision); assert.ok(f.admission);
  f.database.close();
  const backup = await takeStoppedProfileBackupFixture(f.admission, f.clock);
  assert.equal(backup.state, "verified");
  const directory = join_m0(f.root, "backups", "authority");
  const name = readdirSync(directory).find((entry) => entry.endsWith(".manifest.json")); assert.ok(name);
  const backupFiles = Object.fromEntries(readdirSync(directory).map((entry) => [entry, readFileSync(join_m0(directory, entry))]));
  const reopened = AuthorityDatabase.open(f.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "uncertain-audit" }, f.clock, undefined, undefined, undefined, f.store);
  databases.push(reopened);
  assert.throws(() => f.execute(request, failAudit(reopened)), /credential-audit-uncertain/u);
  const credentialPath = join_m0(f.root, "credentials", "protected.json");
  const credentialBytes = readFileSync(credentialPath);
  assert.equal(f.store.read().revision, revision + 1);
  reopened.close();
  const report = await restoreNewestPersonBackup(f.admission, f.admission.machine.acquireOfflineMaintenance(), f.clock);
  const restore = { exitCode: 0, output: JSON.stringify(report) };
  assert.equal(restore.exitCode, 0, restore.output);
  const renewed = f.renewAfterRestore();
  assert.throws(() => f.admission!.assertLive(), /profile-restore-context-expired|released admission/u);
  assert.deepEqual(readFileSync(credentialPath), credentialBytes);
  const restored = AuthorityDatabase.open(renewed.admission, { path: f.path, busyTimeoutMs: 250, migrationOwner: "uncertain-restore-retry" }, f.clock, undefined, undefined, undefined, renewed.store);
  databases.push(restored);
  assert.equal(restored.authority.commands.get(request.commandId), undefined);
  const generation = restored.getMeta().authorityGeneration;
  const foreign = renewed.execute({ ...ordinary(), commandId: request.commandId }, restored);
  assert.equal(foreign.state, "rejected");
  if (foreign.state === "rejected") assert.equal(foreign.code, "command-divergent");
  assert.equal(restored.authority.commands.get(request.commandId), undefined);
  assert.equal(restored.authority.commandAudits.findByCommand(request.commandId), undefined);
  assert.deepEqual(readFileSync(credentialPath), credentialBytes);
  const divergent = structuredClone(request); divergent.payload.entries.sharepointOnboardingRosterUrl.set = "https://roster.example.test/divergent-after-restore";
  assert.equal(renewed.execute(divergent, restored).state, "rejected");
  assert.equal(restored.getMeta().authorityGeneration, generation);
  assert.equal(renewed.execute(request, restored).state, "applied");
  assert.equal(renewed.execute(request, restored).state, "already-applied");
  assert.deepEqual(readFileSync(credentialPath), credentialBytes);
  assert.equal(requireSecret("sharepointOnboardingRosterUrl", createCredentialSecretSource(renewed.store)), "https://roster.example.test/synthetic-private-value");
  const doctor = await composeStorageCommand_m0(rebuildRuntimeIsolation, ["doctor", "--json"], f.clock, { admission: renewed.admission, credentials: renewed.store });
  assert.equal(doctor.exitCode, 0, doctor.output);
  for (const marker of ["synthetic-private-value", "divergent-after-restore"]) {
    assert.equal(doctor.output.includes(marker), false); assert.equal(restore.output.includes(marker), false);
    assert.equal(readFileSync(f.path).includes(Buffer.from(marker)), false);
    for (const bytes of Object.values(backupFiles)) assert.equal(bytes.includes(Buffer.from(marker)), false);
  }
  for (const [entry, bytes] of Object.entries(backupFiles)) assert.deepEqual(readFileSync(join_m0(directory, entry)), bytes);
}
