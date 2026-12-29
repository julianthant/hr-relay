import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { StoreWitnessRefused, type storeOwner } from "../../../../src/backend/storage/admission/stopped-store-witness.js";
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
