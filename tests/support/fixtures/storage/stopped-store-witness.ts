import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { inspectStartupStore, type requireStoreWitness, StoreWitnessRefused, type storeOwner } from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import { readMetaRow } from "../../../../src/backend/storage/sqlite/authority-connection.js";
import { authorityContentFingerprint } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { readFenceTree } from "../../../../src/backend/storage/sqlite/restore-fence-digest.js";
import { captureRestoreWriteFenceProof } from "../../../../src/backend/storage/sqlite/restore-write-fences.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { type BoundProfileStorageFixture, withOfflineMaintenanceSync } from "../../helpers/admission-fixture.js";
import { createGeneratedArtifactRepository } from "../../../../src/backend/storage/sqlite/generated-artifacts.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";

export function witnessFiles(store: ReturnType<typeof storeOwner>) {
  const machine = join(store.stateRoot, "machine"), name = `stopped-store-${store.binding.profileId}`;
  return { pin: join(store.control, name + ".pin"), enrolled: join(store.control, name + ".enrolled"),
    witness: join(machine, name + ".json"), seal: join(machine, "authority-seal-key") };
}

export function evidenceBytes(paths: readonly string[]) {
  return paths.map(path => existsSync(path) ? readFileSync(path) : undefined);
}

export function witnessRefusal(message: string, cause?: string | Error) {
  return (error: unknown) => {
    assert.ok(error instanceof StoreWitnessRefused);
    assert.equal(error.name, "StoreWitnessRefused");
    assert.equal(error.code, "STORAGE_STOPPED_STORE_WITNESS_REFUSED");
    assert.equal(error.message, `stopped-store-witness-${message}`);
    if (typeof cause === "string") {
      assert.ok(error.cause instanceof StoreWitnessRefused);
      assert.equal(error.cause.message, `stopped-store-witness-${cause}`);
    } else assert.equal(error.cause, cause);
    return true;
  };
}

export function registeredExports(database: DatabaseSync) {
  return createGeneratedArtifactRepository({ database, mutate: work => work().result }).exports;
}

export function registerProtectedExport(database: DatabaseSync, exportId: string) {
  return registeredExports(database).register({ exportId, requestedBy: LOCAL_OPERATOR_ACTOR_ID, requestedAt: "2026-11-02T12:00:00.000Z",
    request: { requestVersion: 3, selection: { kind: "activity", from: "2026-11-01", to: "2026-11-02", snapshotToken: "as1.synthetic.snapshot" } } });
}

export function signedPredecessor(fixture: BoundProfileStorageFixture, store: ReturnType<typeof storeOwner>, image: ReturnType<typeof requireStoreWitness>, open: typeof DatabaseSync) {
  const { path } = fixture;
  const files = witnessFiles(store), key = readFileSync(files.seal);
  const capture = () => {
    using database = new open(path, { readOnly: true });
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
    using database = new open(path, { readOnly: true });
    return authorityContentFingerprint(database);
  };
  const startup = () => withOfflineMaintenanceSync(fixture.machine, () => inspectStartupStore(fixture.machine, image.profileId, {
    schemaVersion: predecessor.schemaVersion, authorityGeneration: predecessor.generation, authorityContentFingerprint: fingerprint(),
  }));
  const replay = (value: typeof predecessor) => {
    publish("pin", { current: value });
    publish("witness", value);
  };
  return { files, expected, predecessor, publish, fingerprint, startup, replay };
}
