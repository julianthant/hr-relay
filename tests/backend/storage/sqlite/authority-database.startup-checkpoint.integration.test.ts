import { spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { composeProfileRuntime, composeSelectedProfileStorage } from "../../../../src/backend/app/composition/profile-runtime.js";
import { initializeRegisteredPersonStores } from "../../../../src/backend/app/composition/startup-person-stores.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { acquireEntrypointAdmission } from "../../../../src/backend/storage/admission/bootstrap-admission.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { readLocalDebugLog } from "../../../../src/backend/storage/events/local-debug-log.js";
import { isStartupProfileHeld } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthoritySchemaVersionError } from "../../../../src/backend/storage/sqlite/authority-errors.js";
import { authorityContentFingerprint, inspectNativeAuthority } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { withReadonlyAuthoritySnapshot, withReusableReadonlyAuthoritySnapshots } from "../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { readStartupFile } from "../../../../src/backend/storage/sqlite/startup-file-proof.js";
import { createWorkbookLibraryService } from "../../../../src/backend/workbooks/workbook-library-service.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { testProcessImport } from "../../../support/compiled-process.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { unexpectedWorkbookSync } from "../../../support/helpers/backend/workbook-sync.js";

type ReadinessObserver = { table(name: string): void; row(row: Record<string, unknown>): string };
const readinessCeiling = vi.hoisted(() => ({ exceeded: false }));
vi.mock("../../../../src/backend/storage/sqlite/authority-inspection.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../../src/backend/storage/sqlite/authority-inspection.js")>();
  return { ...actual, authorityContentFingerprint: (database: DatabaseSync, excluded?: string, observer?: ReadinessObserver) => {
    if (observer === undefined) return actual.authorityContentFingerprint(database, excluded);
    actual.authorityContentFingerprint(database, undefined, observer);
    if (!readinessCeiling.exceeded) return undefined;
    observer.table("runs");
    for (let id = 0; id <= 250_000; id += 1) observer.row({ id });
    return undefined;
  } };
});

const cleanups: (() => void | Promise<void>)[] = [];
const fullRunScan = "SELECT * FROM runs ORDER BY id";
afterEach(async () => {
  readinessCeiling.exceeded = false;
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const startupClock = () => manualClock(new Date("2026-10-15T20:00:00.000Z"));

async function inspectedStartup(workspace: string, lifetime: RuntimeLifetimeLock) {
  const inspect = AuthorityDatabase.stopped.inspectRegisteredPersonAtStartup;
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  const scans: { quickChecks: number; runScans: number }[] = [];
  const startup = vi.spyOn(AuthorityDatabase.stopped, "inspectRegisteredPersonAtStartup").mockImplementation((...args) => {
    const first = prepare.mock.calls.length;
    try { return inspect(...args); }
    finally {
      const sql = prepare.mock.calls.slice(first).map(([statement]) => statement);
      scans.push({ quickChecks: sql.filter(statement => statement === "PRAGMA quick_check(1)").length,
        runScans: sql.filter(statement => statement === fullRunScan).length });
    }
  });
  try {
    await initializeRegisteredPersonStores(workspace, lifetime, { primaryDisplay: null }, startupClock());
    return scans[0];
  } finally {
    startup.mockRestore();
    prepare.mockRestore();
  }
}

async function startWithFreshLifetime(workspace: string, profileId: string) {
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  try { return { firstInspection: (await inspectedStartup(workspace, lifetime))?.quickChecks, held: isStartupProfileHeld(lifetime, profileId) }; }
  finally { await lifetime.close(); }
}

it.each(["identical", "missing", "unreadable", "unknown-version", "foreign-build", "unknown-operation", "foreign-schema", "bad-seal", "changed-image"] as const)(
  "uses a receipt only for the identical inspected startup image (%s)", async scenario => {
    const f = await createBoundProfileFixture();
    cleanups.push(() => f.close());
    const { profileId } = f.admission.profileBinding;
    const receipt = join(f.stateRoot, ".startup-inspection.json");
    const pepperPath = join(f.machine.stateRoot, "machine", "authority-seal-key");
    await f.closeController();
    expect(await startWithFreshLifetime(f.workspace, profileId)).toEqual({ firstInspection: 1, held: false });
    expect(existsSync(receipt)).toBe(true);
    if (scenario === "missing") unlinkSync(receipt);
    else if (scenario === "unreadable") writeFileSync(receipt, Buffer.alloc(64 * 1024 + 1), { mode: 0o600 });
    else if (scenario === "changed-image") {
      const raw = new DatabaseSync(f.path);
      try { raw.exec("CREATE TABLE transient_receipt_fixture(id); DROP TABLE transient_receipt_fixture"); }
      finally { raw.close(); }
    } else if (scenario !== "identical") {
      const disk = z.strictObject({ receipt: z.object({ inspection: z.object({ schemaVersion: z.number() }).passthrough() }).passthrough(), mac: z.string() })
        .parse(JSON.parse(readFileSync(receipt, "utf8")));
      if (scenario === "unknown-version") disk.receipt.version = 3;
      else if (scenario === "unknown-operation") disk.receipt.operationVersion = 2;
      else if (scenario === "foreign-schema") disk.receipt.inspection.schemaVersion -= 1;
      else if (scenario === "foreign-build") disk.receipt.build = "f".repeat(64);
      const mac = scenario === "bad-seal" ? "f".repeat(64) : createHmac("sha256", readFileSync(pepperPath))
        .update("relay:registered-person-startup-receipt\0").update(canonicalJsonStringify(disk.receipt)).digest("hex");
      writeFileSync(receipt, JSON.stringify({ receipt: disk.receipt, mac }), { mode: 0o600 });
    }
    expect(await startWithFreshLifetime(f.workspace, profileId)).toEqual({ firstInspection: scenario === "identical" ? 0 : 1, held: false });
  },
);

it.each([["a row proof", false], ["a row proof over the ceiling", true]] as const)(
  "scans rows once at startup and not in the selected open after a reused receipt with %s", async (_proof, exceeded) => {
  const f = await createBoundProfileFixture();
  cleanups.push(() => f.close());
  const { profileId } = f.admission.profileBinding;
  await f.closeController();
  expect(await startWithFreshLifetime(f.workspace, profileId)).toEqual({ firstInspection: 1, held: false });
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  cleanups.push(() => lifetime.close());
  readinessCeiling.exceeded = exceeded;
  expect(await inspectedStartup(f.workspace, lifetime)).toEqual({ quickChecks: 0, runScans: 1 });
  const clock = startupClock();
  const machine = acquireEntrypointAdmission(f.workspace, "shared", lifetime);
  const runtime = composeProfileRuntime({ admission: machine, clock, hostFacts: { primaryDisplay: null } });
  try {
    const active = runtime.storage.session.openInstallationPerson({ at: clock.now().toISOString() });
    expect(active).toMatchObject({ state: "active", profileId });
    if (active.state !== "active") throw new Error("fixture Resume refused");
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    await runtime.storage.prepareSelectedContext(active.token);
    const statements = prepare.mock.calls.map(([sql]) => sql);
    expect(statements).toContain("SELECT seq FROM sqlite_sequence WHERE name=?");
    expect(statements).not.toContain(fullRunScan);
  } finally {
    await runtime.logout.close("shutdown");
    machine.release();
  }
});

it("holds a corrupt store even with an authentic startup receipt for its previous image", async () => {
  const f = await store();
  const { profileId } = f.profile.admission.profileBinding;
  await f.profile.closeController();
  expect(await startWithFreshLifetime(f.profile.workspace, profileId)).toEqual({ firstInspection: 1, held: false });
  expect(existsSync(join(f.profile.stateRoot, ".startup-inspection.json"))).toBe(true);
  f.edit("UPDATE runs SET envelope_json=json_set(envelope_json,'$.unrecognizedFixtureField',1)");
  expect(await startWithFreshLifetime(f.profile.workspace, profileId)).toEqual({ firstInspection: 1, held: true });
});

function scansRuns(work: () => void): boolean {
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  try {
    work();
    return prepare.mock.calls.some(([sql]) => sql === "SELECT * FROM runs ORDER BY id");
  } finally { prepare.mockRestore(); }
}

async function store() {
  const profile = await createBoundProfileFixture();
  cleanups.push(() => profile.close());
  const open = () => AuthorityDatabase.open(profile.admission, {
    path: profile.path, busyTimeoutMs: 250, migrationOwner: "startup-checkpoint",
  }, { credentials: boundProfileCredentials(profile.admission) });
  const run = runRecordOf({ seed: 1, workflow: "person-lookup" });
  const writer = open();
  try {
    writer.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    writer.authority.runs.enqueue(run);
  } finally { writer.close(); }
  const reopen = () => {
    const db = open();
    try { expect(db.authority.runs.get(run.envelope.runId)?.envelope.runId).toBe(run.envelope.runId); }
    finally { db.close(); }
  };
  const edit = (sql: string) => {
    const raw = new DatabaseSync(profile.path);
    try { raw.exec(sql); } finally { raw.close(); }
  };
  return { open, reopen, edit, profile };
}

it("checks the writer's changed rows and skips already checked rows on the first and subsequent reopens", async () => {
  const f = await store();
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  try {
    const db = f.open();
    try {
      const sql = prepare.mock.calls.map(([statement]) => statement);
      expect(sql).toContain("SELECT * FROM runs WHERE id=?");
      expect(sql).not.toContain("SELECT * FROM runs ORDER BY id");
    } finally { db.close(); }
  } finally { prepare.mockRestore(); }
  expect(scansRuns(f.reopen)).toBe(false);
});

it.each([
  ["an outside commit", "UPDATE runs SET id=id"],
  ["a change-log gap", "DELETE FROM authority_changes WHERE seq=(SELECT max(seq) FROM authority_changes)"],
  ["a schema cookie change", "CREATE TABLE transient_scope(id); DROP TABLE transient_scope"],
])("falls back to full inspection after %s", async (_reason, sql) => {
  const f = await store();
  f.reopen();
  expect(scansRuns(f.reopen)).toBe(false);
  f.edit(sql);
  expect(scansRuns(f.reopen)).toBe(true);
});

it("fully inspects a byte-identical replacement file", async () => {
  const f = await store();
  f.reopen();
  expect(scansRuns(f.reopen)).toBe(false);
  copyFileSync(f.profile.path, f.profile.path + ".copy");
  renameSync(f.profile.path + ".copy", f.profile.path);
  expect(scansRuns(f.reopen)).toBe(true);
});

function replaceWithIdenticalBytes(f: Awaited<ReturnType<typeof store>>) {
  f.edit("PRAGMA wal_checkpoint(TRUNCATE)");
  copyFileSync(f.profile.path, f.profile.path + ".copy");
  renameSync(f.profile.path + ".copy", f.profile.path);
}

it.each([
  ["a schema cookie change", (f: Awaited<ReturnType<typeof store>>) => f.edit("CREATE TABLE transient_scope(id); DROP TABLE transient_scope")],
  ["a byte-identical replacement", replaceWithIdenticalBytes],
])("publishes no closing checkpoint after %s while the owner is open", async (_reason, change) => {
  const f = await store();
  f.reopen();
  expect(scansRuns(f.reopen)).toBe(false);
  const writer = f.open();
  try { change(f); } finally { writer.close(); }
  expect(scansRuns(f.reopen)).toBe(true);
});

it("publishes no closing checkpoint when the file is replaced between capture and publication", async () => {
  const f = await store();
  f.reopen();
  expect(scansRuns(f.reopen)).toBe(false);
  const writer = f.open();
  const source = realpathSync(f.profile.path);
  // eslint-disable-next-line @typescript-eslint/unbound-method -- the spy calls the original close with the database receiver.
  const close = DatabaseSync.prototype.close;
  let replaced = false;
  const closing = vi.spyOn(DatabaseSync.prototype, "close").mockImplementation(function closeAfterReplacement(this: DatabaseSync) {
    const location = this.isOpen ? this.location() : null;
    if (!replaced && location !== null && realpathSync(location) === source) {
      replaced = true;
      replaceWithIdenticalBytes(f);
    }
    close.call(this);
  });
  writer.close();
  closing.mockRestore();
  expect(replaced).toBe(true);
  expect(scansRuns(f.reopen)).toBe(true);
});

it("requires full inspection while the previous writer has not proved close", async () => {
  const f = await store();
  f.reopen();
  const writer = f.open();
  try { expect(scansRuns(f.reopen)).toBe(true); }
  finally { writer.close(); }
  expect(scansRuns(f.reopen)).toBe(false);
});

it("closes after an attestation failure and fully inspects the next open", async () => {
  const f = await store();
  f.reopen();
  expect(scansRuns(f.reopen)).toBe(false);
  const writer = f.open();
  const serialize = vi.spyOn(DatabaseSync.prototype, "serialize").mockImplementation(() => { throw new Error("injected image read failure"); });
  try { writer.close(); } finally { serialize.mockRestore(); }
  expect(scansRuns(f.reopen)).toBe(true);
});

it("does not certify an outside commit made while the writable owner is open", async () => {
  const f = await store();
  f.reopen();
  expect(scansRuns(f.reopen)).toBe(false);
  const writer = f.open();
  try {
    f.edit("UPDATE runs SET id=id");
    writer.authority.runs.enqueue(runRecordOf({ seed: 2 }));
  } finally { writer.close(); }
  expect(scansRuns(f.reopen)).toBe(true);
});

it.each(["clean close", "crash before close"] as const)("starts a fresh validator with a full inspection after %s", async end => {
  const f = await store();
  const { profileId } = f.profile.admission.profileBinding;
  await f.profile.closeController();
  const child = (action: string) => spawnSync(process.execPath, ["--import", testProcessImport(), "--input-type=module", "-e", `
    import { DatabaseSync } from "node:sqlite";
    import { join } from "node:path";
    import { acquireEntrypointAdmission } from "./src/backend/storage/admission/bootstrap-admission.ts";
    import { RuntimeLifetimeLock } from "./src/backend/storage/admission/lifetime-lock.ts";
    import { AuthorityDatabase } from "./src/backend/storage/sqlite/authority-database.ts";
    import { FakeKeyringEntry } from "./tests/support/helpers/credential-keychain-fake.ts";
    import { Entry } from "@napi-rs/keyring";
    if (Entry !== FakeKeyringEntry) throw new Error("synthetic keychain required");
    const [, workspace, id, action] = process.argv;
    const lifetime = await RuntimeLifetimeLock.acquire(0);
    const machine = acquireEntrypointAdmission(workspace, "exclusive", lifetime);
    const profile = machine.profiles.admitProfile(id);
    const open = () => AuthorityDatabase.open(profile, { path: join(profile.stateRoot, "state.db"),
      busyTimeoutMs: 250, migrationOwner: "checkpoint-process" });
    let scans = 0;
    const prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function(sql) {
      if (sql === "SELECT * FROM runs ORDER BY id") scans++;
      return prepare.call(this, sql);
    };
    open().close();
    if (scans === 0) throw new Error("fresh validator reused prior proof");
    scans = 0;
    const db = open();
    if (scans !== 0) throw new Error("second open repeated full inspection");
    if (action === "crash before close") process.exit(79);
    db.close();
    profile.release(); machine.release(); await lifetime.close();
  `, f.profile.workspace, profileId, action], { encoding: "utf8" });
  const first = child(end);
  expect(first.status, first.stderr).toBe(end === "clean close" ? 0 : 79);
  const restart = child("clean close");
  expect(restart.status, restart.stderr).toBe(0);
});

it.each(["first", "second"] as const)("carries the registered startup inspection and row proof through the %s writable open", async pass => {
  const f = await store();
  const { profileId } = f.profile.admission.profileBinding;
  await f.profile.closeController();
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  cleanups.push(() => lifetime.close());
  const inspect = () => {
    const machine = RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(f.profile.workspace, lifetime);
    try { return AuthorityDatabase.stopped.inspectRegisteredPersonAtStartup(machine, profileId); }
    finally { machine.release(); }
  };
  const first = inspect();
  expect(scansRuns(() => expect(inspect()).toEqual(first))).toBe(false);
  const open = (verifyRows: boolean) => {
    const machine = acquireEntrypointAdmission(f.profile.workspace, "exclusive", lifetime);
    try {
      const profile = machine.profiles.admitProfile(profileId);
      try {
        expect(scansRuns(() => {
          using db = AuthorityDatabase.open(profile, { path: f.profile.path, busyTimeoutMs: 250, migrationOwner: "startup-resume" });
          if (verifyRows) {
            const directory = mkdtempSync(join(tmpdir(), "owner-image-"));
            try {
              const image = db.backup.writeCommittedImage(join(directory, "image.db"));
              expect(image?.startupProof).toBeDefined();
              expect(image?.startupRows).toBeDefined();
            } finally { rmSync(directory, { recursive: true, force: true }); }
          }
        })).toBe(false);
        expect(scansRuns(() => AuthorityDatabase.stopped.inspectExistingReadOnly(profile, f.profile.path))).toBe(true);
      } finally { profile.release(); }
    } finally { machine.release(); }
  };
  if (pass === "second") { open(false); inspect(); }
  open(true);
});

it("reuses a verified stopped image across a fresh copy of the same source bytes", async () => {
  const f = await store();
  const { profileId } = f.profile.admission.profileBinding;
  await f.profile.closeController();
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  cleanups.push(() => lifetime.close());
  const machine = RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(f.profile.workspace, lifetime);
  try {
    await AuthorityDatabase.stopped.withUpgradeInspections(() => withReusableReadonlyAuthoritySnapshots(async () => {
      const first = AuthorityDatabase.stopped.inspectRegisteredPersonAtStartup(machine, profileId);
      const read = () => withReadonlyAuthoritySnapshot(f.profile.path, database => inspectNativeAuthority(database));
      writeFileSync(f.profile.path, readFileSync(f.profile.path));
      expect(scansRuns(() => expect(read()).toMatchObject({ authorityContentFingerprint: first.authorityContentFingerprint }))).toBe(false);

      expect(existsSync(f.profile.path + "-wal")).toBe(false);
      writeFileSync(f.profile.path + "-wal", "", { mode: 0o600 });
      expect(scansRuns(() => expect(read()).toMatchObject({ authorityContentFingerprint: first.authorityContentFingerprint }))).toBe(false);

      copyFileSync(f.profile.path, f.profile.path + ".copy");
      renameSync(f.profile.path + ".copy", f.profile.path);
      expect(scansRuns(() => expect(read()).toMatchObject({ authorityContentFingerprint: first.authorityContentFingerprint }))).toBe(true);

      AuthorityDatabase.stopped.inspectRegisteredPersonAtStartup(machine, profileId);
      f.edit("UPDATE runs SET id=id");
      expect(scansRuns(read)).toBe(true);

      AuthorityDatabase.stopped.inspectRegisteredPersonAtStartup(machine, profileId);
      writeFileSync(f.profile.path, readFileSync(f.profile.path));
      const serialize = vi.spyOn(DatabaseSync.prototype, "serialize").mockReturnValueOnce(Buffer.from("different private copy"));
      try { expect(scansRuns(read)).toBe(true); } finally { serialize.mockRestore(); }
    }));
  } finally { machine.release(); }
});

it("fingerprints all stored rows while inspecting a current authority snapshot", async () => {
  const f = await store();
  const writer = f.open();
  try {
    createWorkbookLibraryService({ repository: writer.authority.workbooks, sync: unexpectedWorkbookSync,
      clock: manualClock(new Date("2026-10-15T12:00:00.000Z")) })
      .create({ name: "Roster", themes: [], hasFormulas: false, sheets: [{ id: "people", name: "People", width: 1, hidden: [],
        rows: [{ id: "one", cells: [{ value: "Example, Avery" }] }] }] });
  } finally { writer.close(); }
  withReadonlyAuthoritySnapshot(f.profile.path, database => {
    expect(database.prepare("SELECT * FROM workbook_library").all()).toHaveLength(1);
    const fingerprint = authorityContentFingerprint(database);
    const prepare = vi.spyOn(database, "prepare");
    try {
      expect(inspectNativeAuthority(database).authorityContentFingerprint).toBe(fingerprint);
      expect(prepare.mock.calls.filter(([sql]) => sql === "SELECT * FROM runs ORDER BY id")).toHaveLength(1);
    } finally { prepare.mockRestore(); }
  });
});

it("keeps slow stopped recovery diagnostics without invalidating the verified Resume image", async () => {
  const f = await createBoundProfileFixture();
  cleanups.push(() => f.close());
  const { profileId } = f.admission.profileBinding;
  await f.closeController();
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  cleanups.push(() => lifetime.close());
  const clock = manualClock(new Date("2026-11-01T20:00:00Z"));
  let elapsed = 0;
  vi.spyOn(clock, "monotonicMs").mockImplementation(() => elapsed += 100);
  await initializeRegisteredPersonStores(f.workspace, lifetime, { primaryDisplay: null }, clock);

  const log = readLocalDebugLog(join(f.workspace, rebuildRuntimeIsolation.stateRoot));
  expect(log.state === "present" && log.records.some(record => record.payload.kind === "debug"
    && record.payload.event.category === "boot" && record.payload.event.code === "authority-transaction"
    && record.payload.event.reason === "slow-operation")).toBe(true);
  const machine = acquireEntrypointAdmission(f.workspace, "shared", lifetime);
  try {
    const profile = machine.profiles.admitProfile(profileId);
    try {
      expect(scansRuns(() => AuthorityDatabase.open(profile, { path: f.path, busyTimeoutMs: 250,
        migrationOwner: "startup-resume" }).close())).toBe(false);
    } finally { profile.release(); }
  } finally { machine.release(); }
});

it("carries inspection through production startup recovery and checks the recovered rows on first Resume", async () => {
  const f = await createBoundProfileFixture();
  cleanups.push(() => f.close());
  const { profileId } = f.admission.profileBinding;
  const clock = manualClock(new Date("2026-11-01T20:00:00Z"));
  const hostFacts = { primaryDisplay: null };
  const initial = composeSelectedProfileStorage({ machineAdmission: f.machine, admission: f.admission,
    credentials: boundProfileCredentials(f.admission), hostFacts, clock });
  const run = runRecordOf({ seed: 1 });
  try {
    const config = initial.database.authority.runtimeConfig.get();
    if (config === undefined) throw new Error("fixture runtime config missing");
    initial.database.authority.runs.enqueue({ ...run, envelope: { ...run.envelope,
      configSnapshotId: config.configSnapshotId, configFingerprint: config.configFingerprint } });
  } finally { await initial.account.close(); initial.database.close(); }
  await f.closeController();
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  cleanups.push(() => lifetime.close());
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  const fullScan = "SELECT * FROM runs ORDER BY id";
  const openRecovery = AuthorityDatabase.stopped.openStoppedStartupRecovery.bind(AuthorityDatabase);
  const recoveryScans: boolean[] = [];
  vi.spyOn(AuthorityDatabase.stopped, "openStoppedStartupRecovery").mockImplementation((...args) => {
    const start = prepare.mock.calls.length;
    const db = openRecovery(...args);
    recoveryScans.push(prepare.mock.calls.slice(start).some(([sql]) => sql === fullScan));
    return db;
  });
  await initializeRegisteredPersonStores(f.workspace, lifetime, hostFacts, clock);
  expect(recoveryScans).toEqual([false]);
  prepare.mockClear();
  const machine = acquireEntrypointAdmission(f.workspace, "shared", lifetime);
  const runtime = composeProfileRuntime({ admission: machine, clock, hostFacts });
  try {
    const active = runtime.storage.session.openInstallationPerson({ at: clock.now().toISOString() });
    expect(active).toMatchObject({ state: "active", profileId });
    if (active.state !== "active") throw new Error("fixture Resume refused");
    const db = runtime.storage.selectedContext(active.token).database;
    const statements = prepare.mock.calls.map(([sql]) => sql);
    expect(statements).toContain("SELECT seq,table_name,row_key,op,keys_json FROM authority_changes WHERE seq>? ORDER BY seq LIMIT ?");
    expect(statements).not.toContain(fullScan);
    expect(db.authority.runs.get(run.envelope.runId)?.lifecycle).toMatchObject({ state: "terminal", outcome: "cancelled" });
  } finally { await runtime.logout.close("shutdown"); machine.release(); }
});

it("reuses the inspection after an identical rewrite and fully inspects a byte appended beyond the database pages", async () => {
  const f = await store();
  f.reopen();
  expect(scansRuns(f.reopen)).toBe(false);
  writeFileSync(f.profile.path, readFileSync(f.profile.path));
  expect(scansRuns(f.reopen)).toBe(false);
  appendFileSync(f.profile.path, Buffer.from([1]));
  expect(scansRuns(f.reopen)).toBe(true);
});

it("reuses identical WAL bytes with a new timestamp and fully inspects a changed WAL", async () => {
  const f = await store();
  const reader = new DatabaseSync(f.profile.path);
  try {
    reader.exec("BEGIN; SELECT count(*) FROM runs");
    const writer = f.open();
    try { writer.authority.runs.enqueue(runRecordOf({ seed: 2 })); }
    finally { writer.close(); }
    const wal = f.profile.path + "-wal";
    const before = statSync(wal);
    utimesSync(wal, before.atime, new Date(before.mtimeMs + 10_000));
    expect(statSync(wal).mtimeMs).toBeGreaterThan(before.mtimeMs);
    expect(scansRuns(f.reopen)).toBe(false);
    f.edit("UPDATE runs SET id=id");
    expect(scansRuns(f.reopen)).toBe(true);
  } finally { reader.close(); }
});

it.each(["", "-wal"])("digests every byte of the physical file with suffix '%s'", async suffix => {
  const f = await store();
  const path = f.profile.path + ".digest-fixture";
  const main = Buffer.alloc(140_000, 1), wal = Buffer.alloc(80_000, 2);
  writeFileSync(path, main, { mode: 0o600 });
  writeFileSync(path + "-wal", wal, { mode: 0o600 });
  const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const headerFree = (bytes: Buffer) => hash(Buffer.from(bytes).fill(0, 24, 28).fill(0, 40, 44).fill(0, 92, 100));
  expect(readStartupFile(path)).toMatchObject({ state: "observed", file: { main: headerFree(main), wal: hash(wal) } });
  const bytes = suffix === "" ? main : wal;
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(path + suffix, bytes);
  expect(readStartupFile(path)).toMatchObject({ state: "observed", file: { main: headerFree(main), wal: hash(wal) } });
});

it("accepts the committed SQLite WAL and rejects a damaged frame or index on a private copy", async () => {
  const f = await store();
  const writer = f.open();
  const copy = f.profile.path + ".wal-check";
  try {
    writer.authority.runs.enqueue(runRecordOf({ seed: 2 }));
    const copied = spawnSync(process.execPath, ["-e", `
      const { copyFileSync } = require("node:fs");
      for (const suffix of ["", "-wal", "-shm"]) copyFileSync(process.argv[1] + suffix, process.argv[2] + suffix);
    `, f.profile.path, copy], { encoding: "utf8" });
    expect(copied.status, copied.stderr).toBe(0);
  } finally { writer.close(); }
  const wal = readFileSync(copy + "-wal");
  expect(readStartupFile(copy, wal.length).state).toBe("observed");
  expect(readStartupFile(copy, wal.length - 1).state).toBe("unavailable");
  const damaged = Buffer.from(wal);
  damaged[damaged.length - 1] ^= 1;
  writeFileSync(copy + "-wal", damaged);
  expect(readStartupFile(copy, wal.length).state).toBe("unavailable");
  writeFileSync(copy + "-wal", wal);
  const index = readFileSync(copy + "-shm");
  index[48] ^= 1;
  writeFileSync(copy + "-shm", index);
  expect(readStartupFile(copy, wal.length).state).toBe("unavailable");
});

it("refuses unsupported user_version even with an otherwise valid checkpoint", async () => {
  const f = await store();
  f.reopen();
  expect(scansRuns(f.reopen)).toBe(false);
  f.edit("PRAGMA user_version=65535");
  expect(f.open).toThrow(AuthoritySchemaVersionError);
});

it("runs the full check when the attested writer's suffix has a missing entry", async () => {
  const f = await store();
  const observe = vi.spyOn(DatabaseSync.prototype, "prepare");
  const writer = f.open();
  try {
    const native = observe.mock.contexts.find((db): db is DatabaseSync => db instanceof DatabaseSync && db.location() === f.profile.path);
    if (native === undefined) throw new Error("fixture-writer-handle-missing");
    observe.mockRestore();
    writer.withAuthorityTransaction(() => {
      writer.authority.runs.enqueue(runRecordOf({ seed: 2 }));
      native.exec("DELETE FROM authority_changes WHERE seq=(SELECT max(seq) FROM authority_changes)");
    });
  } finally { observe.mockRestore(); writer.close(); }
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  try {
    f.reopen();
    const sql = prepare.mock.calls.map(([statement]) => statement);
    expect(sql).toContain("SELECT seq,table_name,row_key,op,keys_json FROM authority_changes WHERE seq>? ORDER BY seq LIMIT ?");
    expect(sql).toContain("SELECT * FROM runs ORDER BY id");
  } finally { prepare.mockRestore(); }
});
