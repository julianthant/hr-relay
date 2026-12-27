import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { vi } from "vitest";
import { inspectStoppedStore, requireStoreWitness, storeOwner } from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import { publish } from "../../../../src/backend/storage/admission/store-witness-publication.js";
import * as privatePath from "../../../../src/backend/storage/private-path.js";
import { createGeneratedArtifactRepository } from "../../../../src/backend/storage/sqlite/generated-artifacts.js";
import { inspectNativeAuthority } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { withReadonlyAuthoritySnapshot } from "../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { witnessDigest } from "../../../../src/backend/storage/sqlite/restore-fence-digest.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import type { createBoundProfileFixture } from "../../helpers/admission-fixture.js";

type Fixture = Awaited<ReturnType<typeof createBoundProfileFixture>>;
type Store = ReturnType<typeof storeOwner>;

function changeExport(path: string, prior: ReturnType<typeof requireStoreWitness>) {
  using database = new DatabaseSync(path);
  const exports = createGeneratedArtifactRepository({ database, mutate: work => work().result }).exports;
  exports.register({
    exportId: randomUUID(), requestedBy: LOCAL_OPERATOR_ACTOR_ID, requestedAt: "2026-11-02T12:00:00.000Z",
    request: { requestVersion: 3, selection: { kind: "activity", from: "2026-11-01", to: "2026-11-02", snapshotToken: "as1.synthetic.snapshot" } },
  });
  assert.equal(inspectNativeAuthority(database, prior.schemaVersion, false, true).authorityGeneration, prior.generation);
  assert.notEqual(witnessDigest(database, prior.version), prior.fences);
}

function interruptPublication(store: Store, pin: string) {
  const replace = privatePath.replacePrivateFile, stop = new Error("interrupted witness publication");
  const hook = vi.spyOn(privatePath, "replacePrivateFile").mockImplementation((stage, target) => {
    replace(stage, target);
    if (target === pin) throw stop;
  });
  try { assert.throws(() => inspectStoppedStore(store, "stop"), stop); }
  finally { hook.mockRestore(); }
}

export function projectionWitness(f: Fixture, version: 1 | 2, removeSearch: (database: DatabaseSync) => void) {
  const { path, stateRoot } = f, profileId = f.admission.profileBinding.profileId;
  const store = storeOwner(f.machine, profileId), machine = join(store.stateRoot, "machine");
  const name = "stopped-store-" + profileId, pin = join(store.control, name + ".pin"), witness = join(machine, name + ".json");
  const marker = join(store.control, name + ".enrolled"), lock = join(store.control, name + ".lock");
  const backups = join(stateRoot, "backups", "authority");
  f.admission.release();
  const image = requireStoreWitness(store, path);
  if (version === 1) {
    const legacy = { ...image, version, fences: withReadonlyAuthoritySnapshot(path, database => witnessDigest(database, version)) };
    const files = { pin, witness, key: readFileSync(join(machine, "authority-seal-key")) };
    publish(files, "witness", legacy);
    publish(files, "pin", { current: legacy });
    writeFileSync(marker, profileId);
  }
  const prior = requireStoreWitness(store, path);
  assert.equal(prior.version, version);
  {
    using database = new DatabaseSync(path);
    assert.equal(witnessDigest(database, version), prior.fences);
    removeSearch(database);
  }
  const files = [path, pin, witness, marker];
  const good = files.map(file => readFileSync(file));
  const watched = [...files, lock, join(stateRoot, "timeline.db"), join(stateRoot, "dashboard.db"),
    join(store.control, "journal.json"), ...["state.db", "timeline.db", "dashboard.db"]
    .flatMap(base => ["-wal", "-shm", "-journal"].map(suffix => join(stateRoot, base + suffix)))];
  return {
    store, profileId, prior,
    disturb(scenario: string) {
      if (scenario === "changed") changeExport(path, prior);
      if (scenario === "pending") interruptPublication(store, pin);
      if (scenario === "missing") unlinkSync(witness);
      if (scenario === "locked") writeFileSync(lock, JSON.stringify({ nonce: randomUUID() }), { flag: "wx", mode: 0o600 });
    },
    snapshot() {
      return {
        bytes: watched.map(file => existsSync(file) ? readFileSync(file) : undefined),
        backups: existsSync(backups) ? readdirSync(backups).sort().map(file => [file, readFileSync(join(backups, file))]) : undefined,
      };
    },
    recover() {
      if (existsSync(lock)) unlinkSync(lock);
      files.forEach((file, index) => writeFileSync(file, good[index], { mode: 0o600 }));
    },
  };
}
