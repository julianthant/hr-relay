import assert from "node:assert/strict";
import { fstatSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import { commitWithStoreWitness, requireStoreWitness, storeOwner } from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import { darwinWitness } from "../../../../src/backend/storage/private-path.js";
import { readMetaRow } from "../../../../src/backend/storage/sqlite/authority-connection.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";

it.each([false, true])("commits SQLite before witness settlement and only acknowledges a settled write (failure %s)", async fail => {
  const fixture = await createBoundProfileFixture({ sharedMachine: true });
  try {
    const { admission, path } = fixture;
    const store = storeOwner(admission, admission.profileBinding.profileId);
    const prior = requireStoreWitness(store, path);
    const witness = join(store.stateRoot, "machine", `stopped-store-${prior.profileId}.json`);
    const pin = join(store.control, `stopped-store-${prior.profileId}.pin`);
    const original = readFileSync(witness);
    using database = new DatabaseSync(path);
    using reader = new DatabaseSync(path, { readOnly: true });
    database.exec("BEGIN IMMEDIATE; UPDATE database_states SET authority_generation=authority_generation+1,search_generation=search_generation+1 WHERE id=1");
    const write = () => commitWithStoreWitness({ admission, database, path }, () => {
      assert.match(readFileSync(pin, "utf8"), /"pending":/u);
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

it.skipIf(process.platform === "win32").each([
  "shared", "separate", "database only", "machine only", "WAL mismatch", "unsupported", "pending failure", "settled failure", "WAL failure", "machine failure",
])("orders witnessed SQLite commits through checked macOS flushes (%s)", async scenario => {
  const fixture = await createBoundProfileFixture({ sharedMachine: true });
  try {
    const { admission, path } = fixture;
    const store = storeOwner(admission, admission.profileBinding.profileId);
    const prior = requireStoreWitness(store, path);
    const pin = join(store.control, `stopped-store-${prior.profileId}.pin`);
    const machine = join(store.stateRoot, "machine");
    using database = new DatabaseSync(path);
    database.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
    database.exec("UPDATE database_states SET authority_generation=authority_generation+1,search_generation=search_generation+1 WHERE id=1");
    const separate = ["separate", "WAL failure", "machine failure"].includes(scenario);
    const otherMachine = separate || scenario === "machine only";
    const otherDatabase = separate || scenario === "database only";
    const device = lstatSync(store.control, { bigint: true }).dev;
    const events: string[] = [];
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    vi.spyOn(darwinWitness, "volume").mockImplementation(file => {
      if (otherMachine && file.startsWith(machine)) return device + 1n;
      if (scenario === "WAL mismatch" && file === path + "-wal") return device + 3n;
      if (otherDatabase && (file === path || file === path + "-wal")) return device + 2n;
      return lstatSync(file, { bigint: true }).dev;
    });
    vi.spyOn(darwinWitness, "fcntl").mockImplementation((fd, command) => {
      const stat = fstatSync(fd);
      const target = stat.ino === lstatSync(store.control).ino ? "control"
        : stat.ino === lstatSync(machine).ino ? "machine"
        : stat.ino === lstatSync(path + "-wal").ino ? "WAL" : "file";
      if (command === 85) {
        events.push("order " + target);
        return scenario === "unsupported" ? -1 : 0;
      }
      assert.equal(command, 51);
      const point = target === "control" && scenario !== "unsupported"
        ? readFileSync(pin, "utf8").includes('"pending"') ? "pending" : "settled"
        : target;
      events.push("flush " + point);
      return scenario === point + " failure" ? -1 : 0;
    });
    const write = () => {
      commitWithStoreWitness({ admission, database, path }, () => {
        database.exec("COMMIT");
        events.push("commit");
      });
      events.push("ack");
    };
    if (scenario === "WAL mismatch") {
      const original = readFileSync(pin);
      assert.throws(write, /wal-volume/u);
      assert.deepEqual(readFileSync(pin), original);
      assert.equal(database.isTransaction, true);
      return;
    }
    if (scenario.endsWith(" failure")) {
      assert.throws(write, /full-flush/u);
      assert.equal(database.isTransaction, scenario === "pending failure");
      assert.ok(events.includes("flush " + scenario.split(" ")[0]));
      assert.ok(!events.includes("ack"));
      return;
    }
    write();
    const expected = ["flush file", "order control", "order file", "flush pending", "commit",
      ...(otherDatabase || otherMachine ? ["flush WAL"] : []), "order file", otherMachine ? "flush machine" : "order machine",
      "order file", "flush settled", "order control", "ack"];
    assert.deepEqual(events, scenario === "unsupported" ? expected.flatMap(event =>
      event.startsWith("order ") ? [event, event.replace("order ", "flush ")] : [event.replace(/pending|settled/u, "control")]) : expected);
  } finally {
    vi.restoreAllMocks();
    await fixture.close();
  }
});
