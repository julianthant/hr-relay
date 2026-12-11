import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { createOperatorRunDetail, detailDescriptors } from "../../../../src/backend/app/composition/dashboard/run-detail.js";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { withStoppedMachineStorage } from "../../../../src/backend/app/composition/storage-compose.js";
import { randomUUID } from "node:crypto";
import { createRunReadLaneReader } from "../../../../src/backend/runs/queries/item-attempt-history.js";
import { readRunDetail } from "../../../../src/backend/runs/queries/run-detail.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { isStartupProfileHeld } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { LocalizedRunDamageUnprovedError } from "../../../../src/backend/storage/sqlite/authority-run-damage.js";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { OfflineAuthorityRestoreService } from "../../../../src/backend/storage/sqlite/offline-restore.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT, HASH_A, NOW } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";

const clock = manualClock(new Date(NOW));
const OPEN = { busyTimeoutMs: 250, migrationOwner: "localized-damage-fixture" };

async function backup(fixture: Awaited<ReturnType<typeof createBoundProfileFixture>>, db: AuthorityDatabase) {
  const directory = join(fixture.stateRoot, "backups", "authority");
  const service = new AuthorityBackupService(fixture.admission, db.backup, { directory }, clock);
  const result = await service.request({ trigger: "schema-migration", requiredGeneration: db.getMeta().authorityGeneration });
  expect(result.manifests).toHaveLength(1);
}

function corruptCheckpointOverflow(path: string) {
  const bytes = readFileSync(path);
  const pageSize = bytes.readUInt16BE(16);
  const payload = bytes.indexOf(Buffer.alloc(pageSize - 4, "Z"));
  expect(payload).toBeGreaterThan(0);
  expect(payload % pageSize).toBe(4);
  const pages = bytes.length / pageSize;
  expect(bytes.readUInt32BE(payload - 4)).toBeGreaterThan(0);
  bytes.writeUInt32BE(pages + 1, payload - 4);
  writeFileSync(path, bytes);
  using damaged = new DatabaseSync(path, { readOnly: true });
  expect(() => damaged.prepare("SELECT payload_json FROM run_checkpoints").get()).toThrow(
    expect.objectContaining({ errcode: 11 }),
  );
}

function classifyStartup(fixture: Awaited<ReturnType<typeof createBoundProfileFixture>>) {
  const { profileId } = fixture.admission.profileBinding;
  return withStoppedMachineStorage(fixture.workspace, fixture.lifetime, async machine => AuthorityDatabase.stopped.classifyStartupFailure(machine, profileId));
}

async function bootWithoutRestore(fixture: Awaited<ReturnType<typeof createBoundProfileFixture>>) {
  const closed = vi.spyOn(profileBrowserClosure, "probeClosed").mockResolvedValue(undefined);
  const restore = vi.spyOn(OfflineAuthorityRestoreService.prototype, "restoreNewest");
  try {
    await initializeRegisteredPersonStores(fixture.workspace, fixture.lifetime, { primaryDisplay: null }, clock);
    return restore.mock.calls.length;
  } finally { closed.mockRestore(); restore.mockRestore(); }
}

async function seedDamagedCheckpoint(fixture: Awaited<ReturnType<typeof createBoundProfileFixture>>, terminal: boolean) {
  const damaged = runRecordOf({ seed: 891, enqueuedAt: NOW, claimGeneration: 1 });
  const healthy = runRecordOf({ seed: 892, enqueuedAt: NOW });
  {
    using writer = AuthorityDatabase.open(fixture.admission, { ...OPEN, path: fixture.path }, clock, undefined, undefined, undefined,
      boundProfileCredentials(fixture.admission));
    writer.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    await backup(fixture, writer);
    writer.authority.runs.enqueue(damaged);
    writer.authority.runs.enqueue(healthy);
    if (terminal) {
      const ended = testRunService(writer, clock).transition({ commandId: randomUUID(), runId: damaged.envelope.runId,
        expectedVersion: damaged.version, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW } });
      expect(ended.state).toBe("applied");
    }
    const run = damaged.envelope;
    const checkpoint = writer.authority.runCheckpoints.insert({ workflowId: run.workflow, itemId: run.itemId, nodeId: "crm-dates",
      attempt: run.attempt, claimGeneration: damaged.claimGeneration, runId: run.runId, output: { schemaHash: HASH_A, value: "Z".repeat(300_000) },
      descriptorVersion: run.descriptorVersion, contractFingerprint: run.contractFingerprint, implFingerprint: HASH_A, provenance: [], writtenAt: NOW });
    expect(checkpoint.state).toBe("inserted");
  }
  fixture.admission.release();
  fixture.machine.release();
  corruptCheckpointOverflow(fixture.path);
  return { damaged, healthy };
}

it("keeps a damaged run on the live database and still reads a healthy run added after backup", async () => {
  const fixture = await createBoundProfileFixture();
  const { profileId } = fixture.admission.profileBinding;
  try {
    const { damaged, healthy } = await seedDamagedCheckpoint(fixture, true);
    expect(await classifyStartup(fixture)).toEqual({ kind: "localized-run-damage" });
    const inode = statSync(fixture.path).ino;
    expect(await bootWithoutRestore(fixture)).toBe(0);
    expect(isStartupProfileHeld(fixture.lifetime, profileId)).toBe(false);
    expect(statSync(fixture.path).ino).toBe(inode);
    const machine = acquireEntrypointAdmission(fixture.workspace, "exclusive", fixture.lifetime);
    try {
      const profile = machine.profiles.admitProfile(profileId);
      try {
        using database = AuthorityDatabase.open(profile, { ...OPEN, path: fixture.path }, clock);
        const reader = createRunReadLaneReader(database);
        const projection = createOperatorProjection({ stateRoot: fixture.stateRoot, clock, database, reader,
          appVersion: "0.0.0", descriptorSetHash: FingerprintSchema.parse(HASH_A), ledger: createTransactionHistory(database.authority), descriptors: detailDescriptors });
        const deps = createOperatorRunDetail({ database, projection, stateRoot: fixture.stateRoot, runReader: reader,
          canonical: { database, reader, descriptors: detailDescriptors } });
        await expect(readRunDetail(deps, damaged.envelope.runId)).rejects.toMatchObject({ code: "RUN_UNREADABLE" });
        await expect(readRunDetail(deps, healthy.envelope.runId)).resolves.toMatchObject({ runId: healthy.envelope.runId });
      } finally { profile.release(); }
    } finally { machine.release(); }
  } finally { await fixture.close(); }
});

it("holds a person whose damaged checkpoint belongs to a run that is not independently terminal", async () => {
  const fixture = await createBoundProfileFixture();
  const { profileId } = fixture.admission.profileBinding;
  try {
    await seedDamagedCheckpoint(fixture, false);
    await expect(classifyStartup(fixture)).rejects.toBeInstanceOf(LocalizedRunDamageUnprovedError);
    const inode = statSync(fixture.path).ino;
    expect(await bootWithoutRestore(fixture)).toBe(0);
    expect(isStartupProfileHeld(fixture.lifetime, profileId)).toBe(true);
    expect(statSync(fixture.path).ino).toBe(inode);
  } finally { await fixture.close(); }
});

it.each(["missing", "unopenable"] as const)("holds a %s person database when current write evidence cannot be read", async kind => {
  const fixture = await createBoundProfileFixture(), { profileId } = fixture.admission.profileBinding;
  try {
    {
      using writer = AuthorityDatabase.open(fixture.admission, { ...OPEN, path: fixture.path }, clock, undefined, undefined, undefined,
        boundProfileCredentials(fixture.admission));
      await backup(fixture, writer);
    }
    fixture.admission.release();
    fixture.machine.release();
    if (kind === "missing") rmSync(fixture.path);
    else writeFileSync(fixture.path, Buffer.alloc(8_192, 0x5a));
    await bootWithoutRestore(fixture);
    expect(isStartupProfileHeld(fixture.lifetime, profileId)).toBe(true);
    if (kind === "missing") expect(() => statSync(fixture.path)).toThrow(expect.objectContaining({ code: "ENOENT" }));
    else expect(readFileSync(fixture.path)).toEqual(Buffer.alloc(8_192, 0x5a));
  } finally { await fixture.close(); }
});
