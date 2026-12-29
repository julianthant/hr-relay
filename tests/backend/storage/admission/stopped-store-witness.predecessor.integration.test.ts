import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import {
  commitStore, inspectStartupStore, inspectStoppedStore, prepareStoreUpgrade, requireStoreWitness, storeOwner,
} from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import * as privatePath from "../../../../src/backend/storage/private-path.js";
import { readIntPragma, readMetaRow } from "../../../../src/backend/storage/sqlite/authority-connection.js";
import { authorityContentFingerprint, inspectNativeAuthority, normalizedNativeSchema } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { applyAuthorityMigrationsAfter } from "../../../../src/backend/storage/sqlite/authority-upgrades.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/backend/storage/sqlite/migrations.js";
import { readFenceTree } from "../../../../src/backend/storage/sqlite/restore-fence-digest.js";
import { captureRestoreWriteFenceProof } from "../../../../src/backend/storage/sqlite/restore-write-fences.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { restoreSchema56LogTables } from "../../../support/fixtures/storage/historical-recent-schema.js";
import { evidenceBytes, registeredExports, registerProtectedExport, witnessFiles, witnessRefusal } from "../../../support/fixtures/storage/stopped-store-witness.js";
import { createBoundProfileFixture, withOfflineMaintenanceSync } from "../../../support/helpers/admission-fixture.js";

type ProfileFixture = Awaited<ReturnType<typeof createBoundProfileFixture>>;

it("converts a bound schema 65 v1 witness once without migration and refuses replay", async () => {
  const fixture = await createBoundProfileFixture();
  try {
    const { admission, path, stateRoot } = fixture;
    const store = storeOwner(admission, admission.profileBinding.profileId);
    const image = requireStoreWitness(store, path);
    const exportId = randomUUID();
    const backups = join(stateRoot, "backups", "authority");
    const seed = () => {
      using database = new DatabaseSync(path);
      const retained = registerProtectedExport(database, exportId);
      assert.equal(readIntPragma(database, "user_version"), 65);
      assert.equal(readMetaRow(database).schema_version, 65);
      assert.doesNotMatch(normalizedNativeSchema(database), /commands_target_write_attempt_idx/u);
      const source = inspectNativeAuthority(database, 65);
      assert.equal(source.schemaVersion, 65);
      assert.equal(source.authorityGeneration, image.generation);
      assert.equal(source.installationId, image.installationId);
      assert.equal(source.profileId, image.profileId);
      return { retained, source };
    };
    const { retained, source } = seed();
    assert.equal(existsSync(backups), false);
    const { current, predecessor, replay, files } = convertPredecessor(fixture, store, image);
    assert.equal(predecessor.schemaVersion, 65);
    assert.equal(current.schemaVersion, 65);
    assert.equal(current.generation, source.authorityGeneration);
    {
      using database = new DatabaseSync(path, { readOnly: true });
      assert.deepEqual(registeredExports(database).getFile(exportId), retained);
      assert.equal(inspectNativeAuthority(database, 65).authorityContentFingerprint, source.authorityContentFingerprint);
    }
    replay(predecessor);
    const paths = [files.pin, files.witness, files.enrolled, path];
    const before = evidenceBytes(paths);
    assert.throws(() => inspectStoppedStore(store, "enroll"), witnessRefusal("enrollment"));
    assert.deepEqual(evidenceBytes(paths), before);
    assert.equal(existsSync(backups), false);
  } finally { await fixture.close(); }
});

function convertPredecessor(fixture: ProfileFixture, store: ReturnType<typeof storeOwner>, image: ReturnType<typeof requireStoreWitness>) {
  const { path } = fixture;
  const files = witnessFiles(store), key = readFileSync(files.seal);
  const capture = () => {
    using database = new DatabaseSync(path, { readOnly: true });
    using proof = captureRestoreWriteFenceProof(read => read(database));
    const meta = readMetaRow(database);
    const predecessor = { ...image, schemaVersion: meta.schema_version, generation: meta.authority_generation, version: 1, fences: proof.digest };
    return { predecessor, expected: readFenceTree(database).digest };
  };
  const { predecessor, expected } = capture();
  assert.equal(predecessor.generation, image.generation);
  assert.notEqual(expected, image.fences);
  const publish = (role: "pin" | "witness", value: unknown) => {
    const mac = createHmac("sha256", key).update(`relay:stopped-store:${role}:v1\0`).update(canonicalJsonStringify(value)).digest("hex");
    writeFileSync(files[role], canonicalJsonStringify({ value, mac }));
  };
  const fingerprint = () => {
    using database = new DatabaseSync(path, { readOnly: true });
    return authorityContentFingerprint(database);
  };
  const startup = () => withOfflineMaintenanceSync(fixture.machine, () => inspectStartupStore(fixture.machine, image.profileId, {
    schemaVersion: predecessor.schemaVersion, authorityGeneration: predecessor.generation, authorityContentFingerprint: fingerprint(),
  }));
  const replay = (value: typeof predecessor) => {
    publish("pin", { current: value });
    publish("witness", value);
  };
  writeFileSync(files.enrolled, image.profileId);
  for (const changed of [{ fences: "a".repeat(64) }, { generation: image.generation + 1 }]) {
    replay({ ...predecessor, ...changed });
    const paths = [files.pin, files.witness, files.enrolled, path], before = evidenceBytes(paths);
    assert.throws(() => inspectStoppedStore(store, "enroll"), witnessRefusal("generation"));
    assert.deepEqual(evidenceBytes(paths), before);
  }
  replay(predecessor);
  assert.deepEqual(requireStoreWitness(store, path), predecessor);
  const replace = privatePath.replacePrivateFile, stop = new Error("interrupted format upgrade");
  const hook = vi.spyOn(privatePath, "replacePrivateFile").mockImplementation((stage, target) => {
    replace(stage, target);
    if (target === files.enrolled) throw stop;
  });
  try {
    assert.throws(startup, witnessRefusal("enrollment", stop));
  } finally { hook.mockRestore(); }
  assert.throws(() => requireStoreWitness(store, path), witnessRefusal("stale"));
  const pending = evidenceBytes([files.pin, files.witness, files.enrolled]);
  publish("pin", { current: { ...predecessor, fences: "c".repeat(64) },
    pending: { ...predecessor, version: 2, publication: randomUUID(), fences: expected } });
  publish("witness", { ...predecessor, fences: "c".repeat(64) });
  assert.throws(startup, witnessRefusal("generation"));
  const [pin, witness] = pending;
  assert.ok(pin && witness);
  writeFileSync(files.pin, pin);
  writeFileSync(files.witness, witness);
  startup();
  const current = requireStoreWitness(store, path);
  assert.equal(current.version, 2);
  assert.equal(current.fences, expected);
  assert.notEqual(current.publication, image.publication);
  const settled = [files.pin, files.witness, files.enrolled];
  const beforeReopen = evidenceBytes(settled);
  startup();
  assert.deepEqual(evidenceBytes(settled), beforeReopen);
  assert.deepEqual(requireStoreWitness(store, path), current);
  return { files, expected, predecessor, current, publish, fingerprint, startup, replay };
}

it.each(["current", "schema 56", "schema 56 with a changed artifact"])("authenticates the predecessor on %s before upgrading once and refusing replay", async schema => {
  const fixture = await createBoundProfileFixture();
  try {
    const { admission, path } = fixture;
    const store = storeOwner(admission, admission.profileBinding.profileId);
    const image = requireStoreWitness(store, path);
    {
      using database = new DatabaseSync(path);
      if (schema !== "current") restoreSchema56LogTables(database);
      database.exec(`INSERT INTO artifacts(id,kind,sink_id,version,payload_json,created_at)
        VALUES('retained','generated','retained',1,'{}','2026-11-02T12:00:00.000Z')`);
    }
    const { files, expected, predecessor, current, publish, fingerprint, startup, replay } = convertPredecessor(fixture, store, image);
    if (schema !== "current") {
      const upgrade = { schemaVersion: current.schemaVersion, generation: current.generation, fingerprint: fingerprint() };
      const pending = { ...current, schemaVersion: image.schemaVersion, publication: randomUUID() };
      const retry = { current, pending, upgrade };
      publish("pin", { ...retry, upgrade: { ...upgrade, fingerprint: "a".repeat(64) } });
      assert.throws(startup, witnessRefusal("upgrade-source"));
      publish("pin", retry);
      const pinned = readFileSync(files.pin);
      startup();
      assert.deepEqual(readFileSync(files.pin), pinned);
    }
    replay(predecessor);
    assert.throws(() => inspectStoppedStore(store, "enroll"), witnessRefusal("enrollment"));
    if (schema !== "current") {
      writeFileSync(files.enrolled, image.profileId);
      const upgrade = { schemaVersion: predecessor.schemaVersion, generation: predecessor.generation, fingerprint: fingerprint() };
      const pending = { ...predecessor, schemaVersion: image.schemaVersion, publication: randomUUID() };
      for (const fault of ["fingerprint", "fences"]) {
        const current = fault === "fences" ? { ...predecessor, fences: "c".repeat(64) } : predecessor;
        publish("witness", current);
        publish("pin", { current, pending, upgrade: fault === "fingerprint" ? { ...upgrade, fingerprint: "a".repeat(64) } : upgrade });
        const paths = [files.pin, files.witness, files.enrolled, path], before = evidenceBytes(paths);
        assert.throws(startup, witnessRefusal(fault === "fingerprint" ? "upgrade-source" : "unproved"));
        assert.deepEqual(evidenceBytes(paths), before);
      }
      publish("witness", predecessor);
      publish("pin", { current: predecessor, pending, upgrade });
      startup();
      const converted = requireStoreWitness(store, path);
      assert.equal(converted.version, 2);
      assert.equal(converted.fences, expected);
      assert.equal(converted.schemaVersion, 56);
      if (schema === "schema 56 with a changed artifact") {
        {
          using source = new DatabaseSync(path);
          source.exec("UPDATE artifacts SET version=2 WHERE id='retained'");
          assert.equal(readMetaRow(source).authority_generation, converted.generation);
          assert.notEqual(readFenceTree(source).digest, converted.fences);
        }
        assert.notEqual(fingerprint(), upgrade.fingerprint);
        const paths = [files.pin, files.witness, files.enrolled, path], before = evidenceBytes(paths);
        assert.throws(startup, witnessRefusal("generation"));
        assert.deepEqual(evidenceBytes(paths), before);
        return;
      }
      startup();
      assert.deepEqual(requireStoreWitness(store, path), converted);
      const expectedPin = prepareStoreUpgrade({ admission, path }, upgrade);
      assert.ok(expectedPin);
      using database = new DatabaseSync(path);
      database.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE");
      commitStore({ admission, database, path, upgrade, expectedPin }, () => {
        applyAuthorityMigrationsAfter(database, upgrade.schemaVersion, {
          now: "2026-11-02T12:00:00.000Z", captureFile: () => { throw new Error("unexpected capture"); },
        });
        database.prepare("UPDATE database_states SET schema_version=? WHERE id=1").run(CURRENT_AUTHORITY_SCHEMA_VERSION);
        database.exec(`PRAGMA user_version=${CURRENT_AUTHORITY_SCHEMA_VERSION}`);
      }, () => database.exec("COMMIT"));
      const upgraded = requireStoreWitness(store, path);
      assert.notEqual(upgraded.publication, converted.publication);
      assert.ok(upgraded.schemaVersion > 56);
      assert.equal(upgraded.schemaVersion, CURRENT_AUTHORITY_SCHEMA_VERSION);
      assert.equal(upgraded.fences, readFenceTree(database).digest);
      inspectStoppedStore(store, "enroll");
      assert.deepEqual(requireStoreWitness(store, path), upgraded);
    }
  } finally { await fixture.close(); }
});
