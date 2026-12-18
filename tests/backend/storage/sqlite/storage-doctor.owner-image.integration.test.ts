import assert from "node:assert/strict";
import childProcesses, { type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { openSync, readSync, writeSync, closeSync, statSync, copyFileSync, existsSync, renameSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it, vi } from "vitest";
import { z } from "zod";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { createReadonlyAuthoritySnapshot, withActiveAuthorityObservation } from "../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { doctorAuthorityStorage, inspectReadinessSnapshot, StorageDoctorObservationChangedError } from "../../../../src/backend/storage/sqlite/storage-doctor.js";
import { AuthorityHealthPreflightRunner } from "../../../../src/backend/storage/sqlite/authority-health-runner.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { createCredentialDoctorFixtures } from "../../../support/helpers/credential-doctor-fixtures.js";
import { NOW, UUID_1 } from "../../../support/fixtures/phase1c-contract-fixtures.js";

const cleanups: (() => void | Promise<void>)[] = [];
const { fixture } = createCredentialDoctorFixtures(cleanups);
const actualSpawn = childProcesses.spawnSync, actualChild = childProcesses.spawn;
afterEach(async () => { vi.restoreAllMocks(); syncBuiltinESMExports(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const context = { signal: new AbortController().signal, timeoutMs: 10_000, deadlineMonotonicMs: 10_000, redaction: "presence-only" as const };
const SNAPSHOT_DIRECTORY = /relay-readonly-authority-/u;

type Fixture = Awaited<ReturnType<typeof fixture>>;

it.each(["identical", "missing", "changed"] as const)("inspects Readiness with an %s startup image proof", async state => {
  const f = await fixture();
  if (state === "changed") journalWrite(f);
  await withActiveAuthorityObservation(f.options.authorityPath, f.database.backup, async () => {
    const snapshot = createReadonlyAuthoritySnapshot(f.options.authorityPath);
    assert.ok(snapshot.startupProof);
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    try {
      const startupProof = state === "missing" ? undefined : snapshot.startupProof;
      const report = inspectReadinessSnapshot({ path: snapshot.path, startupProof, busyTimeoutMs: 100 });
      assert.ok(report.authority.state === "healthy");
      assert.ok(report.authority.inspection);
      assert.equal(prepare.mock.calls.some(([sql]) => sql === "SELECT * FROM runs ORDER BY id"), state !== "identical");
      assert.equal(report.authority.inspection.authorityContentFingerprint === snapshot.startupProof.inspection.authorityContentFingerprint, state !== "changed");
    } finally { prepare.mockRestore(); }
  });
});

function journalWrite(f: Fixture): void {
  f.database.authority.notifications.create({ notificationId: randomUUID(), actorId: "local-operator", dedupeFingerprint: randomUUID().replaceAll("-", "").padEnd(64, "e"),
    trigger: "failed", channel: "ping", status: "unread", snooze: { state: "not-snoozed" }, title: "Fixture notice",
    summary: "Concurrent fixture write", links: [{ kind: "run", runId: UUID_1 }], count: 1, lastSeenAt: NOW, version: 1, createdAt: NOW, updatedAt: NOW });
}

function checkpointDuringSnapshotRead(f: Fixture, raceAt?: number) {
  const seen = new WeakSet<DatabaseSync>();
  const state = { snapshots: 0, raced: false };
  // eslint-disable-next-line @typescript-eslint/unbound-method -- the spy calls the original prepare with the database receiver.
  const prepare = DatabaseSync.prototype.prepare;
  vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function prepareDuringRace(this: DatabaseSync, ...args: Parameters<DatabaseSync["prepare"]>) {
    if (!seen.has(this) && SNAPSHOT_DIRECTORY.test(this.location() ?? "")) {
      seen.add(this);
      state.snapshots += 1;
      if (state.snapshots === raceAt) {
        const live = new DatabaseSync(f.options.authorityPath);
        try { live.exec("PRAGMA wal_checkpoint(TRUNCATE)"); journalWrite(f); } finally { live.close(); }
        state.raced = true;
      }
    }
    return prepare.apply(this, args);
  });
  return state;
}

it("keeps a normal report when a live checkpoint or write hits every active-authority read", async () => {
  const f = await fixture();
  journalWrite(f);
  const census = checkpointDuringSnapshotRead(f);
  const baseline = await doctorAuthorityStorage(f.admission, f.options, undefined, f.credentialStore, f.database.backup);
  assert.equal(baseline.authority.state, "healthy");
  assert.equal(baseline.spanAuthority.state, "reconciled");
  vi.restoreAllMocks();
  assert.ok(census.snapshots >= 1, `the owner image is read (saw ${String(census.snapshots)})`);
  for (let raceAt = 1; raceAt <= census.snapshots; raceAt += 1) {
    const race = checkpointDuringSnapshotRead(f, raceAt);
    const report = await doctorAuthorityStorage(f.admission, f.options, undefined, f.credentialStore, f.database.backup);
    assert.equal(report.authority.state, "healthy", `snapshot read ${String(raceAt)}`);
    assert.equal(report.spanAuthority.state, "reconciled");
    assert.equal(race.raced, true);
    vi.restoreAllMocks();
  }
});

async function backupChangedDuringRead(f: Fixture, owner: Fixture["database"]["backup"] | undefined) {
  const service = new AuthorityBackupService(f.admission, f.database.backup, { directory: f.options.backupDirectory }, systemClock);
  const taken = await service.request({ trigger: "schema-migration", requiredGeneration: f.database.getMeta().authorityGeneration });
  const manifest = taken.manifests.at(-1);
  assert.ok(manifest);
  const backupPath = join(f.options.backupDirectory, manifest.backupFileName);
  const readers = new Set<string>();
  let changed = false;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- the spy calls the original prepare with the database receiver.
  const prepare = DatabaseSync.prototype.prepare;
  const reading = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function prepareDuringBackupChange(this: DatabaseSync, ...args: Parameters<DatabaseSync["prepare"]>) {
    const location = this.location() ?? "";
    if (!changed && readers.has(location)) {
      changed = true;
      const live = new DatabaseSync(backupPath);
      try { live.exec("PRAGMA user_version=1"); } finally { live.close(); }
    }
    return prepare.apply(this, args);
  });
  const copying = vi.spyOn(childProcesses, "spawnSync").mockImplementation((command, args, options) => {
    if (Array.isArray(args) && typeof args[3] === "string" && typeof args[4] === "string") {
      try {
        const sources = z.array(z.object({ path: z.string() })).safeParse(JSON.parse(args[4]));
        if (sources.success && sources.data.some(source => source.path === backupPath)) readers.add(args[3]);
      } catch (error) { void error; }
    }
    return actualSpawn(command, args, options);
  });
  syncBuiltinESMExports();
  try {
    const report = await doctorAuthorityStorage(f.admission, f.options, undefined, f.credentialStore, owner);
    assert.equal(changed, true);
    const candidate = report.restoreCandidates.find(entry => entry.state === "invalid");
    if (report.backup.state !== "invalid" || candidate?.state !== "invalid") {
      return { backup: report.backup.state, code: "", candidate: candidate?.state ?? "absent", candidateCode: "" };
    }
    return { backup: report.backup.state, code: report.backup.cause.code, candidate: candidate.state, candidateCode: candidate.cause.code };
  } finally { reading.mockRestore(); copying.mockRestore(); syncBuiltinESMExports(); }
}

it("reports the same invalid backup when the backup changes during its read with or without an owner", async () => {
  const f = await fixture();
  const withoutOwner = await backupChangedDuringRead(f, undefined);
  const withOwner = await backupChangedDuringRead(f, f.database.backup);
  assert.deepEqual(withOwner, withoutOwner);
  assert.deepEqual(withoutOwner, { backup: "invalid", code: "backup-invalid", candidate: "invalid", candidateCode: "backup-invalid" });
});

function corruptTablePage(path: string): void {
  const checkpoint = new DatabaseSync(path);
  try { checkpoint.exec("VACUUM; PRAGMA wal_checkpoint(TRUNCATE)"); } finally { checkpoint.close(); }
  const fd = openSync(path, "r+");
  try {
    const header = Buffer.alloc(100);
    assert.equal(readSync(fd, header, 0, 100, 0), 100);
    const declared = header.readUInt16BE(16);
    const pageSize = declared === 1 ? 65536 : declared;
    assert.ok(pageSize >= 512);
    const size = statSync(path).size;
    const type = Buffer.alloc(1);
    let chosen: number | undefined;
    for (let offset = pageSize; offset + 1 <= size; offset += pageSize) {
      assert.equal(readSync(fd, type, 0, 1, offset), 1);
      if (type[0] === 0x0d || type[0] === 0x05) { chosen = offset; break; }
    }
    if (chosen === undefined) throw new Error("no table page to corrupt");
    type[0] = 0x00;
    assert.equal(writeSync(fd, type, 0, 1, chosen), 1);
  } finally { closeSync(fd); }
}

it("still reports an unhealthy authority when a live page is corrupt", async () => {
  const f = await fixture();
  corruptTablePage(f.options.authorityPath);
  for (const owner of [undefined, f.database.backup]) {
    const report = await doctorAuthorityStorage(f.admission, f.options, undefined, f.credentialStore, owner);
    assert.notEqual(report.authority.state, "healthy");
    const observation = await new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, owner).run(context);
    assert.equal(observation.state, "unhealthy");
  }
  assert.throws(() => f.database.close(), /database disk image is malformed/u);
});

const BINDING_SQL = "SELECT installation_id AS installationId,profile_id AS profileId FROM database_states WHERE id=1";

function duringBindingRead(effect: () => void) {
  const state = { fired: false, imageDirectory: undefined as string | undefined };
  vi.spyOn(childProcesses, "spawnSync").mockImplementation((command, args, options) => {
    if (Array.isArray(args) && typeof args[2] === "string" && args[2].includes("PRAGMA schema_version") && typeof args[4] === "string"
      && SNAPSHOT_DIRECTORY.test(args[4]) && state.imageDirectory === undefined) state.imageDirectory = dirname(args[4]);
    return actualSpawn(command, args, options);
  });
  syncBuiltinESMExports();
  // eslint-disable-next-line @typescript-eslint/unbound-method -- the spy calls the original prepare with the database receiver.
  const prepare = DatabaseSync.prototype.prepare;
  vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function prepareDuringBinding(this: DatabaseSync, ...args: Parameters<DatabaseSync["prepare"]>) {
    if (!state.fired && args[0] === BINDING_SQL && state.imageDirectory !== undefined && dirname(this.location() ?? "") === state.imageDirectory) {
      state.fired = true;
      effect();
    }
    return prepare.apply(this, args);
  });
  return state;
}

it("keeps a verified backup restore-eligible when a checkpoint lands during the binding read", async () => {
  const f = await fixture();
  const service = new AuthorityBackupService(f.admission, f.database.backup, { directory: f.options.backupDirectory }, systemClock);
  const taken = await service.request({ trigger: "schema-migration", requiredGeneration: f.database.getMeta().authorityGeneration });
  assert.ok(taken.manifests[0]);
  const race = duringBindingRead(() => {
    journalWrite(f);
    const live = new DatabaseSync(f.options.authorityPath);
    try { live.exec("PRAGMA busy_timeout=2000; PRAGMA wal_checkpoint(TRUNCATE)"); } finally { live.close(); }
  });
  const report = await doctorAuthorityStorage(f.admission, f.options, undefined, f.credentialStore, f.database.backup);
  assert.equal(race.fired, true);
  const candidate = report.restoreCandidates.find(entry => entry.state === "verified-compatible");
  if (candidate === undefined || candidate.state !== "verified-compatible") throw new Error("verified-backup-missing");
  assert.equal(candidate.restoreEligibility.state, "eligible");
});

it("rejects the pass as changed when another database is renamed onto the path during the binding read", async () => {
  const f = await fixture();
  const service = new AuthorityBackupService(f.admission, f.database.backup, { directory: f.options.backupDirectory }, systemClock);
  const taken = await service.request({ trigger: "schema-migration", requiredGeneration: f.database.getMeta().authorityGeneration });
  assert.ok(taken.manifests[0]);
  const replacement = `${f.options.authorityPath}.replacement`;
  const race = duringBindingRead(() => {
    copyFileSync(f.options.authorityPath, replacement);
    renameSync(replacement, f.options.authorityPath);
  });
  await assert.rejects(doctorAuthorityStorage(f.admission, f.options, undefined, f.credentialStore, f.database.backup),
    (error: unknown) => error instanceof StorageDoctorObservationChangedError);
  assert.equal(race.fired, true);
});

function replaceOwnerImageChild(replace: (start: typeof actualChild, ...call: [command: string, args: string[], options: SpawnOptions]) => ChildProcess) {
  const state: { child?: ChildProcess; directory?: string } = {};
  vi.spyOn(childProcesses, "spawn").mockImplementation((command, args, options) => {
    if (typeof args[2] !== "string" || typeof args[4] !== "string" || !args[2].includes("PRAGMA schema_version")) return actualChild(command, args, options);
    assert.equal(state.child, undefined, "readiness started a second owner image");
    state.directory = dirname(args[4]);
    state.child = replace(actualChild, command, [...args], options);
    return state.child;
  });
  syncBuiltinESMExports();
  return state;
}

function assertOwnerImageRemoved({ directory }: ReturnType<typeof replaceOwnerImageChild>) {
  assert.ok(directory !== undefined, "readiness started no owner image child");
  assert.equal(existsSync(directory), false);
}

it.each(["copy failure", "timeout"] as const)("reports an owner image %s in readiness after one authority capture", async failure => {
  const f = await fixture();
  const mainThreadCopies: string[] = [];
  vi.spyOn(childProcesses, "spawnSync").mockImplementation((command, args, options) => {
    if (Array.isArray(args) && typeof args[2] === "string" && /PRAGMA schema_version|source\.descriptor/u.test(args[2])
      && args.slice(3).some(arg => String(arg).includes(f.options.authorityPath))) mainThreadCopies.push(String(args[3]));
    return actualSpawn(command, args, options);
  });
  const capture = replaceOwnerImageChild((start, command, _args, options) => {
    if (failure === "copy failure") return start(command, ["-e", "process.exit(1)"], options);
    assert.equal(options.timeout, 5_000);
    assert.equal(options.killSignal, "SIGKILL");
    return start(command, ["-e", "setInterval(() => {}, 1000)"], { ...options, timeout: 300 });
  });
  const report = await doctorAuthorityStorage(f.admission, f.options, undefined, f.credentialStore, f.database.backup, true);
  if (report.authority.state !== "degraded") throw new Error("owner-image-failure-unreported");
  assert.equal(report.authority.cause.summary, "authority-readonly-owner-image-failed");
  assert.equal(capture.child?.signalCode, failure === "timeout" ? "SIGKILL" : null);
  assertOwnerImageRemoved(capture);
  assert.deepEqual(mainThreadCopies, []);
  assert.deepEqual(report.authorityUpgrades, { state: "unavailable", cause: report.authority.cause });
});

it("keeps the main thread running while live readiness copies the owner image", async () => {
  const f = await fixture();
  const gate = join(f.workspace, "owner-image-gate");
  let mainThreadRan = false;
  replaceOwnerImageChild((start, command, args, options) => {
    setImmediate(() => {
      journalWrite(f);
      mainThreadRan = true;
      writeFileSync(gate, "");
    });
    const wait = `while (!require("node:fs").existsSync(${JSON.stringify(gate)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);\n`;
    return start(command, args.map((arg, index) => index === 2 ? wait + arg : arg), options);
  });
  const observation = await new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database.backup).run(context);
  assert.equal(mainThreadRan, true, "the owner image copy held the main thread");
  assert.equal(observation.state, "healthy", observation.summary);
});

it("kills the owner image child and removes its directory when live readiness is aborted", async () => {
  const f = await fixture();
  const abort = new AbortController();
  const capture = replaceOwnerImageChild((start, command, _args, options) => start(command, ["-e", "setInterval(() => {}, 1000)"], options)
    .once("spawn", () => { abort.abort(new Error("operator cancelled")); }));
  await assert.rejects(new AuthorityHealthPreflightRunner(f.admission, f.options, undefined, f.credentialStore, f.database.backup)
    .run({ ...context, signal: abort.signal }), /operator cancelled/u);
  assert.equal(capture.child?.signalCode, "SIGKILL");
  assertOwnerImageRemoved(capture);
});

it.each([
  { reason: "owner-image-source-mismatch", index: 6, value: "0" },
  { reason: "owner-image-companion-mismatch", index: 7, value: "[]" },
])("refuses live readiness on $reason in the owner image child", async ({ reason, index, value }) => {
  const f = await fixture();
  let output = "";
  const capture = replaceOwnerImageChild((start, command, args, options) => {
    const child = start(command, args.map((arg, position) => position === index ? value : arg), options);
    child.stdout?.on("data", chunk => { output += String(chunk); });
    return child;
  });
  const report = await doctorAuthorityStorage(f.admission, f.options, undefined, f.credentialStore, f.database.backup, true);
  assert.equal(output, JSON.stringify({ message: reason }));
  if (report.authority.state !== "degraded") throw new Error("owner-image-refusal-unreported");
  assert.equal(report.authority.cause.summary, "authority-readonly-owner-image-failed");
  assertOwnerImageRemoved(capture);
});
