import { readFenceTree } from "../../../../src/backend/storage/sqlite/restore-fence-digest.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { readBootSettings } from "../../../../src/backend/runtime/settings/settings-runtime.js";
import { PREFERENCES_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { AuthorityDatabase } from "../../../support/helpers/synthetic-database-admission.js";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { startupStandingForProfile } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { upgradeProfileAtStartup, upgradeReadyProfileStorage } from "../../../../src/backend/storage/maintenance/upgrade.js";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { createGeneratedArtifactRepository } from "../../../../src/backend/storage/sqlite/generated-artifacts.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { existsSync, fstatSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import {
  assertConversionStoreWitness, assertReadableStore, beginStoreWitness, bindConversionStoreWitness, commitStore, commitWithStoreWitness,
  inspectStartupStore, inspectStoppedStore, prepareStoreUpgrade, requireStoreWitness, StoreWitnessRefused, storeOwner,
} from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import * as privatePath from "../../../../src/backend/storage/private-path.js";
import { authorityContentFingerprint, inspectNativeAuthority } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { applyAuthorityMigrationsAfter } from "../../../../src/backend/storage/sqlite/authority-upgrades.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/backend/storage/sqlite/migrations.js";
import { readMetaRow } from "../../../../src/backend/storage/sqlite/authority-connection.js";
import { changeLogHighWater } from "../../../../src/backend/storage/sqlite/authority-change-admission.js";
import { captureRestoreWriteFenceProof } from "../../../../src/backend/storage/sqlite/restore-write-fences.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { restoreSchema56LogTables } from "../../../support/fixtures/storage/historical-recent-schema.js";
import { createBoundProfileFixture, prepareUnenrolledPredecessor, withOfflineMaintenanceSync } from "../../../support/helpers/admission-fixture.js";

function witnessFiles(store: ReturnType<typeof storeOwner>) {
  const machine = join(store.stateRoot, "machine"), name = `stopped-store-${store.binding.profileId}`;
  return { pin: join(store.control, name + ".pin"), enrolled: join(store.control, name + ".enrolled"),
    witness: join(machine, name + ".json"), seal: join(machine, "authority-seal-key") };
}

function evidenceBytes(paths: readonly string[]) {
  return paths.map(path => existsSync(path) ? readFileSync(path) : undefined);
}

function witnessRefusal(message: string, cause?: string | Error) {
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

it.each([
  ["pin", "missing", [true, false, false]],
  ["enrolled", "missing", [true, true, false]],
  ["witness", "stale", [true, true, true]],
] as const)("refuses initial enrollment interrupted after publishing %s", async (point, detail, present) => {
  const fixture = await createBoundProfileFixture({ sharedMachine: true });
  try {
    const store = storeOwner(fixture.admission, fixture.admission.profileBinding.profileId);
    const files = witnessFiles(store), evidence = [files.pin, files.enrolled, files.witness];
    const key = readFileSync(files.seal), stop = new Error("synthetic enrollment stop");
    evidence.forEach(path => unlinkSync(path));
    const replace = privatePath.replacePrivateFile, write = privatePath.writePrivateStage;
    const stops = [vi.spyOn(privatePath, "replacePrivateFile").mockImplementation((stage, path) => {
      replace(stage, path);
      if (path === files[point]) throw stop;
    }), vi.spyOn(privatePath, "writePrivateStage").mockImplementation((path, bytes, sync) => {
      write(path, bytes, sync);
      if (path === files[point]) throw stop;
    })];
    try {
      assert.throws(() => bindConversionStoreWitness(store, key, null, () => {}),
        point === "enrolled" ? witnessRefusal("enrollment", stop) : error => error === stop);
    } finally { stops.forEach(mock => mock.mockRestore()); }
    assert.deepEqual(evidence.map(path => existsSync(path)), present);
    const watched = [...evidence, files.seal, fixture.path], before = evidenceBytes(watched);
    assert.throws(() => assertConversionStoreWitness(store, key, true), witnessRefusal(`${detail}-initial-enrollment-interrupted`, detail));
    assert.throws(() => assertConversionStoreWitness(store, key), witnessRefusal(detail));
    assert.throws(() => assertReadableStore(store), witnessRefusal(detail));
    assert.throws(() => requireStoreWitness(store, fixture.path), witnessRefusal(detail));
    assert.deepEqual(evidenceBytes(watched), before);
  } finally { await fixture.close(); }
});

it.each([
  ["forged pin", "invalid"], ["foreign installation", "missing"], ["foreign person", "missing"],
  ["foreign database", "missing"], ["missing pin", "missing"], ["non-null current", "missing"],
  ["upgrade pin", "missing"], ["replacement pin", "missing"], ["different witness", "stale"],
  ["different enrollment marker", "missing"],
] as const)("preserves the original conversion refusal for %s", async (fault, detail) => {
  const fixture = await createBoundProfileFixture({ sharedMachine: true });
  try {
    const store = storeOwner(fixture.admission, fixture.admission.profileBinding.profileId);
    const image = requireStoreWitness(store, fixture.path), files = witnessFiles(store), key = readFileSync(files.seal);
    const pending = { ...image, publication: randomUUID(),
      installationId: fault === "foreign installation" ? randomUUID() : image.installationId,
      profileId: fault === "foreign person" ? randomUUID() : image.profileId,
      sourceDatabaseIdentity: fault === "foreign database" ? "f".repeat(64) : image.sourceDatabaseIdentity };
    const value = { current: fault === "non-null current" ? image : null, pending,
      ...(fault === "replacement pin" ? { replaced: image } : {}),
      ...(fault === "upgrade pin" ? { upgrade: { schemaVersion: image.schemaVersion, generation: image.generation, fingerprint: image.fences } } : {}) };
    const mac = createHmac("sha256", key).update("relay:stopped-store:pin:v1\0").update(canonicalJsonStringify(value)).digest("hex");
    if (fault === "missing pin") unlinkSync(files.pin);
    else writeFileSync(files.pin, canonicalJsonStringify({ value, mac: fault === "forged pin" ? "0".repeat(64) : mac }));
    if (fault !== "different witness") unlinkSync(files.witness);
    if (fault === "different enrollment marker") writeFileSync(files.enrolled, randomUUID());
    const watched = [files.pin, files.enrolled, files.witness, files.seal, fixture.path], before = evidenceBytes(watched);
    assert.throws(() => assertConversionStoreWitness(store, key, true), witnessRefusal(detail, fault === "forged pin" ? "signature" : undefined));
    assert.deepEqual(evidenceBytes(watched), before);
  } finally { await fixture.close(); }
});

it("refuses restore custody asserted by an unissued admission", async () => {
  const fixture = await createBoundProfileFixture();
  const { admission } = fixture;
  try {
    const { profileBinding } = admission;
    const impostor: unknown = Object.create(RuntimeAdmission.prototype, {
      profileBinding: { value: profileBinding },
      readInstallationContext: { value: () => admission.readInstallationContext() },
      restore: { value: { hasCapturedAuthorityRestore: () => true } },
    });
    assert.ok(impostor instanceof RuntimeAdmission);
    assert.throws(() => storeOwner(impostor, profileBinding.profileId), /runtime-admission: missing or released admission/u);
  } finally { await fixture.close(); }
});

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
    vi.spyOn(privatePath.darwinWitness, "volume").mockImplementation(file => {
      if (otherMachine && file.startsWith(machine)) return device + 1n;
      if (scenario === "WAL mismatch" && file === path + "-wal") return device + 3n;
      if (otherDatabase && (file === path || file === path + "-wal")) return device + 2n;
      return lstatSync(file, { bigint: true }).dev;
    });
    vi.spyOn(privatePath.darwinWitness, "fcntl").mockImplementation((fd, command) => {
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

it("reads the summary again after a second writer changed a table the first writer did not", async () => {
  const fixture = await createBoundProfileFixture({ sharedMachine: true });
  try {
    const { admission, path } = fixture;
    const store = storeOwner(admission, admission.profileBinding.profileId);
    using first = new DatabaseSync(path);
    using second = new DatabaseSync(path);
    const save = (database: DatabaseSync, sql: string) => {
      database.exec("BEGIN IMMEDIATE");
      const dataVersion = Number(database.prepare("PRAGMA data_version").get()?.data_version);
      const cursor = changeLogHighWater(database);
      const capture = beginStoreWitness({ admission, database, path }, cursor, dataVersion);
      database.exec(`${sql};
        UPDATE database_states SET authority_generation=authority_generation+1,search_state='invalid',search_generation=NULL WHERE id=1`);
      commitWithStoreWitness({ admission, database, path, capture, high: changeLogHighWater(database) }, () => { database.exec("COMMIT"); });
      const proof = readFenceTree(database);
      assert.equal(requireStoreWitness(store, path).fences, proof.digest);
      return proof.digest;
    };
    const generated = (id: string) => `INSERT INTO artifacts(id,kind,sink_id,version,payload_json,created_at)
      VALUES('${id}','generated','${id}',1,'{}','2026-11-02T12:00:00.000Z')`;
    const empty = save(first, "SELECT 1");
    const changed = save(second, generated("second-writer"));
    assert.notEqual(changed, empty);
    assert.equal(save(first, "SELECT 1"), changed);
    second.exec(generated("unwitnessed"));
    const prior = requireStoreWitness(store, path);
    assert.throws(() => save(first, "SELECT 1"), witnessRefusal("replay"));
    first.exec("ROLLBACK");
    assert.deepEqual(requireStoreWitness(store, path), prior);
  } finally { await fixture.close(); }
});

it.each(["current", "schema 56", "schema 56 with a changed artifact"])("authenticates the predecessor on %s before upgrading once and refusing replay", async schema => {
  const fixture = await createBoundProfileFixture();
  try {
    const { admission, path } = fixture;
    const store = storeOwner(admission, admission.profileBinding.profileId);
    const files = witnessFiles(store), key = readFileSync(files.seal);
    const image = requireStoreWitness(store, path);
    const seed = () => {
      using database = new DatabaseSync(path);
      if (schema !== "current") restoreSchema56LogTables(database);
      database.exec(`INSERT INTO artifacts(id,kind,sink_id,version,payload_json,created_at)
        VALUES('retained','generated','retained',1,'{}','2026-11-02T12:00:00.000Z')`);
      return readFenceTree(database).digest;
    };
    const expected = seed();
    assert.notEqual(expected, image.fences);
    const legacy = () => {
      using database = new DatabaseSync(path, { readOnly: true });
      using proof = captureRestoreWriteFenceProof(read => read(database));
      return { ...image, schemaVersion: readMetaRow(database).schema_version, version: 1, fences: proof.digest };
    };
    const publish = (role: "pin" | "witness", value: unknown) => {
      const mac = createHmac("sha256", key).update(`relay:stopped-store:${role}:v1\0`).update(canonicalJsonStringify(value)).digest("hex");
      writeFileSync(files[role], canonicalJsonStringify({ value, mac }));
    };
    const predecessor = legacy();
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
    startup();
    assert.deepEqual(requireStoreWitness(store, path), current);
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

function registeredExports(database: DatabaseSync) {
  return createGeneratedArtifactRepository({ database, mutate: work => work().result }).exports;
}

async function interruptUpgrade(scenario: "rollback" | "committed" | "completion",
  direct: () => Promise<unknown>, path: string, store: ReturnType<typeof storeOwner>) {
  const files = witnessFiles(store), replace = privatePath.replacePrivateFile, stop = new Error("interrupted stopped migration");
  const hook = vi.spyOn(privatePath, "replacePrivateFile").mockImplementation((stage, target) => {
    replace(stage, target);
    if (scenario === "completion" && target === files.witness) throw stop;
    if (scenario === "rollback" && target === files.pin) throw stop;
  });
  const write = privatePath.writePrivateStage, prior = readFileSync(files.witness);
  const stageHook = vi.spyOn(privatePath, "writePrivateStage").mockImplementation((stage, bytes, sync) => {
    if (scenario === "committed" && dirname(stage) === dirname(files.witness) && stage.includes(".stopped-store.")) throw stop;
    write(stage, bytes, sync);
  });
  try { await assert.rejects(direct, stop); } finally {
    stageHook.mockRestore();
    hook.mockRestore();
  }
  if (scenario === "committed") assert.deepEqual(readFileSync(files.witness), prior);
  assert.throws(() => requireStoreWitness(store, path), witnessRefusal("stale"));
  using database = new DatabaseSync(path, { readOnly: true });
  assert.equal(readMetaRow(database).schema_version, scenario === "rollback" ? 56 : CURRENT_AUTHORITY_SCHEMA_VERSION);
}

function backupEvidence(root: string) {
  if (!existsSync(root)) return undefined;
  return readdirSync(root).sort().map(name => [name, readFileSync(join(root, name))]);
}

async function refuseBeforeCutover(scenario: "locked" | "republished", fixture: Awaited<ReturnType<typeof createBoundProfileFixture>>,
  store: ReturnType<typeof storeOwner>, paths: string[]) {
  const { machine, stateRoot, path } = fixture, { profileId } = store.binding;
  const lock = join(store.control, `stopped-store-${profileId}.lock`), backups = join(stateRoot, "backups", "authority");
  const snapshot = () => ({ files: evidenceBytes([...paths, lock]), members: readdirSync(stateRoot).sort(), backups: backupEvidence(backups) });
  let before: ReturnType<typeof snapshot> | undefined;
  let tick = 0;
  const now = vi.spyOn(performance, "now");
  try {
    const attempt = () => upgradeProfileAtStartup(profileBrowserClosure, machine, profileId, {
      hostFacts: { primaryDisplay: null }, clock: systemClock, onStage(stage) {
        if (stage !== "migration") return;
        if (scenario === "locked") {
          writeFileSync(lock, JSON.stringify({ nonce: randomUUID() }), { flag: "wx", mode: 0o600 });
          now.mockImplementation(() => ++tick * 10_001);
        } else inspectStoppedStore(store, "stop");
        before = snapshot();
      },
    });
    if (scenario === "locked") await assert.rejects(attempt, { code: "PRIVATE_FILE_LOCK_UNAVAILABLE" });
    else await assert.rejects(attempt, witnessRefusal("replay"));
    assert.ok(before?.backups?.length);
    assert.deepEqual(snapshot(), before);
    assert.notEqual(startupStandingForProfile(fixture.lifetime, profileId)?.standing, "open");
    using source = new DatabaseSync(path, { readOnly: true });
    assert.equal(inspectNativeAuthority(source, 56).schemaVersion, 56);
  } finally {
    now.mockRestore();
    if (scenario === "locked" && before) unlinkSync(lock);
  }
}

type ProfileFixture = Awaited<ReturnType<typeof createBoundProfileFixture>>;

function prepareCutover(fixture: ProfileFixture, changed: boolean) {
  const { machine, path, stateRoot } = fixture;
  const { profileId } = fixture.admission.profileBinding;
  const store = storeOwner(machine, profileId), files = witnessFiles(store);
  const hostFacts = { primaryDisplay: null }, exportId = randomUUID();
  fixture.admission.release();
  prepareUnenrolledPredecessor(machine, profileId);
  {
    using database = new DatabaseSync(path);
    restoreSchema56LogTables(database);
    registeredExports(database).register({ exportId, requestedBy: LOCAL_OPERATOR_ACTOR_ID, requestedAt: "2026-11-02T12:00:00.000Z",
      request: { requestVersion: 3, selection: { kind: "activity", from: "2026-11-01", to: "2026-11-02", snapshotToken: "as1.synthetic.snapshot" } } });
  }
  inspectStoppedStore(store, "enroll");
  const prior = requireStoreWitness(store, path);
  assert.equal(prior.schemaVersion, 56);
  assert.equal(prior.version, 2);
  const direct = () => upgradeProfileAtStartup(profileBrowserClosure, machine, profileId, { hostFacts, clock: systemClock });
  if (changed) {
    using database = new DatabaseSync(path);
    const exports = registeredExports(database);
    assert.deepEqual(exports.fail(exportId, 1), exports.getFile(exportId));
    assert.equal(inspectNativeAuthority(database, 56).authorityGeneration, prior.generation);
    assert.notEqual(readFenceTree(database).digest, prior.fences);
  }
  const logs = ["timeline.db", "dashboard.db"].flatMap(name => ["", "-wal", "-shm"].map(suffix => join(stateRoot, name + suffix)));
  for (const log of logs) if (existsSync(log)) unlinkSync(log);
  assert.ok(logs.every(log => !existsSync(log)));
  const paths = [path, files.pin, files.enrolled, files.witness, ...logs], before = evidenceBytes(paths);
  return { store, path, profileId, exportId, prior, paths, before, direct, hostFacts, changed };
}

type Cutover = ReturnType<typeof prepareCutover>;

async function refuseCutover(scenario: "direct" | "manual", { machine, lifetime, stateRoot }: ProfileFixture,
  { direct, profileId, hostFacts }: Cutover, backup: { mock: { calls: readonly unknown[] } }) {
  const backups = join(stateRoot, "backups", "authority");
  const membership = backupEvidence(backups);
  const manual = () => upgradeReadyProfileStorage(profileBrowserClosure, machine, profileId, { input: { plan: false, hostFacts }, clock: systemClock });
  await assert.rejects(scenario === "direct" ? direct : manual, witnessRefusal("generation"));
  assert.equal(backup.mock.calls.length, 0);
  assert.deepEqual(backupEvidence(backups), membership);
  assert.notEqual(startupStandingForProfile(lifetime, profileId)?.standing, "open");
}

async function restartCutover(scenario: "held" | "healthy" | "rollback" | "committed" | "completion",
  { machine, lifetime, workspace, stateRoot }: ProfileFixture, { direct, path, store, profileId, hostFacts }: Cutover,
  backup: { mock: { calls: readonly unknown[] } }) {
  const backups = join(stateRoot, "backups", "authority");
  if (scenario === "rollback" || scenario === "committed" || scenario === "completion") {
    await interruptUpgrade(scenario, direct, path, store);
  }
  machine.release();
  await initializeRegisteredPersonStores(workspace, lifetime, hostFacts, systemClock);
  const standing = startupStandingForProfile(lifetime, profileId);
  if (scenario === "held") {
    assert.ok(standing?.standing === "held");
    assert.equal(standing.code, "STORAGE_STOPPED_STORE_WITNESS_REFUSED");
    assert.equal(backup.mock.calls.length, 0);
    assert.equal(existsSync(backups), false);
  } else assert.equal(standing?.standing, "open");
}

function verifyCutover({ changed, paths, before, path, exportId, store, prior }: Cutover) {
  if (changed) assert.deepEqual(evidenceBytes(paths), before);
  using database = new DatabaseSync(path, { readOnly: true });
  const version = changed ? 56 : CURRENT_AUTHORITY_SCHEMA_VERSION;
  assert.equal(inspectNativeAuthority(database, version).schemaVersion, version);
  assert.equal(registeredExports(database).getFile(exportId)?.state, changed ? "failed" : "pending");
  const current = requireStoreWitness(store, path);
  if (changed) assert.deepEqual(current, prior);
  else {
    assert.equal(current.schemaVersion, version);
    assert.equal(current.fences, readFenceTree(database).digest);
    assert.notEqual(current.publication, prior.publication);
  }
}

it.each(["held", "direct", "manual", "locked", "republished", "healthy", "rollback", "committed", "completion"] as const)("checks the schema 56 protected export through %s startup", async scenario => {
  const fixture = await createBoundProfileFixture();
  const backup = vi.spyOn(AuthorityBackupService.prototype, "request");
  const closed = vi.spyOn(profileBrowserClosure, "probeClosed").mockResolvedValue(undefined);
  try {
    if (scenario === "manual") {
      using database = AuthorityDatabase.open({ path: fixture.path, busyTimeoutMs: 250, migrationOwner: "unit-test" }, { clock: systemClock });
      database.withAuthorityTransaction(repositories => {
        const initial = readBootSettings(repositories);
        assert.equal(repositories.runtimeConfig.get(), undefined);
        const resolved = resolveConfigWithProvenance(initial.settings, { primaryDisplay: null }, systemClock,
          { stateRoot: fixture.stateRoot, artifactRoot: fixture.admission.artifactRoot });
        const active = repositories.runtimeConfig.initialize({ ...PREFERENCES_SNAPSHOT, configSnapshotId: randomUUID(), revision: initial.revision,
          fingerprint: resolved.fingerprint, capturedAt: systemClock.now().toISOString(), capturedBy: LOCAL_OPERATOR_ACTOR_ID,
          config: resolved.config, provenance: resolved.provenance });
        assert.deepEqual(repositories.runtimeConfig.get(), active);
        assert.equal(active.settingsFingerprint, initial.settingsFingerprint);
      });
    }
    const cutover = prepareCutover(fixture, scenario === "held" || scenario === "direct" || scenario === "manual");
    if (scenario === "locked" || scenario === "republished") {
      await refuseBeforeCutover(scenario, fixture, cutover.store, cutover.paths);
      return;
    }
    if (scenario === "direct" || scenario === "manual") await refuseCutover(scenario, fixture, cutover, backup);
    else await restartCutover(scenario, fixture, cutover, backup);
    verifyCutover(cutover);
  } finally {
    backup.mockRestore();
    closed.mockRestore();
    await fixture.close();
  }
});
