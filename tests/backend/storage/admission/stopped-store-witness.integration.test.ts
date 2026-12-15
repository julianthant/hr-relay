import assert from "node:assert/strict";
import { mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { commitWithStoreWitness, requireStoreWitness, storeOwner } from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import { readMetaRow } from "../../../../src/backend/storage/sqlite/authority-connection.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

it.each([false, true])("commits SQLite before witness settlement and only acknowledges a settled write (failure %s)", async fail => {
  const fixture = await createBoundProfileFixture({ sharedMachine: true });
  try {
    const { admission, path } = fixture;
    const store = storeOwner(admission, admission.profileBinding.profileId);
    const prior = requireStoreWitness(store, path);
    const witness = join(store.stateRoot, "machine", `stopped-store-${prior.profileId}.json`);
    const original = readFileSync(witness);
    using database = new DatabaseSync(path);
    using reader = new DatabaseSync(path, { readOnly: true });
    database.exec("BEGIN IMMEDIATE; UPDATE database_states SET authority_generation=authority_generation+1,search_generation=search_generation+1 WHERE id=1");
    const write = () => commitWithStoreWitness({ admission, database, path }, () => {
      database.exec("COMMIT");
      assert.equal(readMetaRow(reader).authority_generation, prior.generation + 1);
      assert.deepEqual(readFileSync(witness), original);
      if (fail) {
        unlinkSync(witness);
        mkdirSync(witness);
      }
    });
    if (fail) {
      assert.throws(write, { code: /^(?:EISDIR|EPERM|EACCES|ENOTDIR)$/u });
      assert.throws(() => requireStoreWitness(store, path), /stopped-store-witness/u);
    } else {
      write();
      assert.equal(requireStoreWitness(store, path).generation, prior.generation + 1);
    }
    assert.equal(readMetaRow(reader).authority_generation, prior.generation + 1);
  } finally { await fixture.close(); }
});
