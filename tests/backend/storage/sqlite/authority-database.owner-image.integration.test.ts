import assert from "node:assert/strict";
import childProcesses, { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it, vi } from "vitest";
import { PREFLIGHT_CHECKS } from "../../../../src/models/runtime/runtime-dependencies.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { captureCanonicalProfileBinding } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { createReadonlyAuthoritySnapshot, withActiveAuthorityObservation } from "../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";

const cleanups: (() => void | Promise<void>)[] = [];

const actualSpawn = childProcesses.spawnSync;
const AUTHORITY_HEALTH_BUDGET_MS = PREFLIGHT_CHECKS.find(check => check.id === "authority.health")?.timeoutMs ?? 0;

afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function openOwner(migrationOwner: string) {
  const fixture = await createBoundProfileFixture(), { path, admission } = fixture;
  cleanups.push(() => fixture.close());
  const database = AuthorityDatabase.open(admission, { path, busyTimeoutMs: 250, migrationOwner },
    { credentials: boundProfileCredentials(admission) });
  cleanups.push(() => { database.close(); });
  const directory = mkdtempSync(join(tmpdir(), "owner-image-"));
  cleanups.push(() => { rmSync(directory, { recursive: true, force: true }); });
  return { path, database, binding: admission.profileBinding, destination: join(directory, "authority.sqlite") };
}

function readImage(path: string) {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const cookie = database.prepare("PRAGMA schema_version").get()?.schema_version;
    const quick = database.prepare("PRAGMA quick_check(1)").get()?.quick_check;
    return { cookie, quick };
  } finally { database.close(); }
}

it("writes the committed owner image to a new private file with the owner's schema cookie", async () => {
  const { path, database, destination } = await openOwner("owner-image-write");
  const image = database.backup.writeCommittedImage(destination);
  assert.ok(image);
  const written = readImage(destination);
  assert.equal(written.quick, "ok");
  assert.equal(written.cookie, readImage(path).cookie);
  if (process.platform !== "win32") assert.equal(statSync(destination).mode & 0o777, 0o600);
});

it("refuses to write the owner image over an existing destination", async () => {
  const { database, destination } = await openOwner("owner-image-existing");
  assert.ok(database.backup.writeCommittedImage(destination));
  const before = readFileSync(destination);
  assert.throws(() => database.backup.writeCommittedImage(destination), /authority-image-backup-failed/u);
  assert.ok(readFileSync(destination).equals(before));
});

it.skipIf(process.platform !== "linux" && process.platform !== "darwin")("accepts source timestamp changes on the same file after capturing an owner image binding", async () => {
  const { path, database, binding } = await openOwner("owner-image-binding");
  await withActiveAuthorityObservation(path, database.backup, async () => {
    const captured = captureCanonicalProfileBinding(path, binding);
    try {
      const before = statSync(path);
      utimesSync(path, before.atime, new Date(before.mtimeMs - 60_000));
      const after = statSync(path);
      assert.notEqual(after.mtimeMs, before.mtimeMs);
      assert.equal(after.dev, before.dev);
      assert.equal(after.ino, before.ino);
      assert.doesNotThrow(captured.assertUnchanged);
    } finally { captured.dispose(); }
  });
});

it("uses an independent file copy when the owner cannot provide a Windows image", async () => {
  const { path, database } = await openOwner("owner-image-windows-copy");
  const owner = {
    writeCommittedImage(destination: string) {
      const platform = vi.spyOn(os, "platform").mockReturnValue("win32");
      syncBuiltinESMExports();
      try { return database.backup.writeCommittedImage(destination); }
      finally { platform.mockRestore(); syncBuiltinESMExports(); }
    },
  };
  await withActiveAuthorityObservation(path, owner, async () => {
    const snapshot = createReadonlyAuthoritySnapshot(path);
    try {
      assert.equal(snapshot.pointInTime, undefined);
      assert.equal(snapshot.startupProof, undefined);
      assert.deepEqual(readImage(snapshot.path), readImage(path));
    } finally { snapshot.dispose(); }
  });
});

it("kills a stalled owner image child at its bound and removes the snapshot directory", async () => {
  const { path, database } = await openOwner("owner-image-stalled");
  let destination: string | undefined;
  vi.spyOn(childProcesses, "spawnSync").mockImplementation((command, args, options) => {
    if (!Array.isArray(args) || typeof args[2] !== "string" || !args[2].includes("PRAGMA schema_version")) return actualSpawn(command, args, options);
    assert.ok(typeof options?.timeout === "number" && options.timeout > 0 && options.timeout < AUTHORITY_HEALTH_BUDGET_MS);
    assert.equal(options.killSignal, "SIGKILL");
    destination = typeof args[4] === "string" ? args[4] : undefined;
    return actualSpawn(command, ["-e", "setInterval(() => {}, 1000)"], { ...options, timeout: 300 });
  });
  syncBuiltinESMExports();
  await assert.rejects(withActiveAuthorityObservation(path, database.backup, async () => { createReadonlyAuthoritySnapshot(path); }),
    /authority-readonly-owner-image-failed/u);
  assert.ok(destination);
  assert.equal(existsSync(dirname(destination)), false);
});

it("declines the owner image when the path no longer names the owner's file", async () => {
  const { path, database, destination } = await openOwner("owner-image-replaced");
  const moved = `${path}.owner`;
  renameSync(path, moved);
  copyFileSync(moved, path);
  try { assert.equal(database.backup.writeCommittedImage(destination), undefined); }
  finally { renameSync(moved, path); }
  assert.equal(existsSync(destination), false);
});

it("refuses before opening SQLite when the child receives the wrong source identity", async () => {
  const { database, destination } = await openOwner("owner-image-child-mismatch");
  vi.spyOn(childProcesses, "spawnSync").mockImplementation((command, args, options) => {
    if (!Array.isArray(args) || typeof args[2] !== "string" || !args[2].includes("PRAGMA schema_version")) return actualSpawn(command, args, options);
    const childArgs: string[] = args.map(String);
    childArgs[6] = "0";
    return actualSpawn(command, childArgs, options);
  });
  syncBuiltinESMExports();
  assert.throws(() => database.backup.writeCommittedImage(destination),
    (error: unknown) => error instanceof Error && JSON.stringify(error.cause).includes("owner-image-source-mismatch"));
  assert.equal(existsSync(destination), false);
});

const swapSourceDuringOpen = `
{
  const sqlite = require("node:sqlite");
  const { renameSync, statSync } = require("node:fs");
  const [live, , , inode] = process.argv.slice(1);
  const replacement = live + ".replacement", moved = live + ".owner";
  sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
    constructor(path, options) {
      if (path !== live) { super(path, options); return; }
      renameSync(live, moved);
      renameSync(replacement, live);
      try { super(path, options); }
      finally {
        renameSync(live, replacement);
        renameSync(moved, live);
      }
      if (String(statSync(live, { bigint: true }).ino) !== inode) throw new Error("owner-path-not-restored");
      process.stderr.write("opened-replacement-and-restored-path\\n");
    }
  };
}
`;

async function assertOwnerImageRefused({ path, database }: Awaited<ReturnType<typeof openOwner>>, script: string, marker: string, reason: string) {
  let destination: string | undefined, openedReplacement = false;
  vi.spyOn(childProcesses, "spawnSync").mockImplementation((command, args, options) => {
    if (!Array.isArray(args) || typeof args[2] !== "string" || typeof args[4] !== "string" || !args[2].includes("PRAGMA schema_version")) {
      return actualSpawn(command, args, options);
    }
    destination = args[4];
    const childArgs: string[] = args.map(String);
    childArgs[2] = script + args[2];
    const child = actualSpawn(command, childArgs, options);
    openedReplacement = String(child.stderr).includes(marker);
    return child;
  });
  syncBuiltinESMExports();
  await assert.rejects(withActiveAuthorityObservation(path, database.backup, async () => { createReadonlyAuthoritySnapshot(path); }),
    (error: unknown) => error instanceof Error && error.message === "authority-readonly-owner-image-failed"
      && error.cause instanceof Error && JSON.stringify(error.cause.cause).includes(reason));
  assert.equal(openedReplacement, true);
  assert.ok(destination);
  assert.equal(existsSync(dirname(destination)), false);
}

it.skipIf(process.platform === "win32")("refuses a different SQLite source handle after the path returns to the owner's inode", async () => {
  const owner = await openOwner("owner-image-swapped-at-open");
  copyFileSync(owner.path, `${owner.path}.replacement`);
  await assertOwnerImageRefused(owner, swapSourceDuringOpen, "opened-replacement-and-restored-path", "owner-image-source-mismatch");
});

const swapCompanionsDuringFirstRead = `
{
  const { DatabaseSync } = require("node:sqlite");
  const { realpathSync, renameSync } = require("node:fs");
  const live = realpathSync(process.argv[1]);
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql) {
    if (sql !== "PRAGMA schema_version" || this.location() !== live) return prepare.call(this, sql);
    const suffixes = ["-wal", "-shm"];
    for (const suffix of suffixes) {
      renameSync(live + suffix, live + ".owner" + suffix);
      renameSync(live + ".replacement" + suffix, live + suffix);
    }
    let row;
    try { row = prepare.call(this, sql).get(); }
    finally {
      for (const suffix of suffixes) {
        renameSync(live + suffix, live + ".replacement" + suffix);
        renameSync(live + ".owner" + suffix, live + suffix);
      }
    }
    process.stderr.write("pinned-replacement-cookie:" + String(row.schema_version) + "\\n");
    return { get: () => row };
  };
}
`;

it.skipIf(process.platform === "win32")("refuses a different WAL and index opened at the pinned read while the main inode stays fixed", async () => {
  const owner = await openOwner("owner-image-swapped-companions");
  const replacementPath = `${owner.path}.replacement`;
  await owner.database.backup.onlineBackupTo(replacementPath);
  const replacement = new DatabaseSync(replacementPath);
  try {
    replacement.exec("PRAGMA journal_mode=WAL; CREATE TABLE replacement_page(value TEXT)");
    const cookie = readImage(replacementPath).cookie;
    assert.equal(typeof cookie, "number");
    assert.notEqual(cookie, readImage(owner.path).cookie);
    const mainBefore = statSync(owner.path, { bigint: true });
    await assertOwnerImageRefused(owner, swapCompanionsDuringFirstRead, `pinned-replacement-cookie:${String(cookie)}\n`, "owner-image-companion-mismatch");
    const mainAfter = statSync(owner.path, { bigint: true });
    assert.equal(mainAfter.dev, mainBefore.dev);
    assert.equal(mainAfter.ino, mainBefore.ino);
  } finally { replacement.close(); }
});

const peerWriter = `
const { DatabaseSync } = require("node:sqlite");
const database = new DatabaseSync(process.argv[1], { timeout: 2000 });
let commits = 0;
const timer = setInterval(() => {
  const next = commits + 1;
  database.exec("BEGIN IMMEDIATE; UPDATE runs SET envelope_json=json_set(envelope_json, '$.pairFixture', " + String(next) + "); COMMIT");
  commits = next;
  process.stdout.write(String(commits) + "\\n");
  if (commits % 5 === 0) database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
}, 5);
process.stdin.on("end", () => { clearInterval(timer); database.close(); });
process.stdin.resume();
`;

function readPair(path: string) {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return database.prepare("SELECT json_extract(envelope_json, '$.pairFixture') AS value FROM runs ORDER BY id").all().map(row => row.value);
  } finally { database.close(); }
}

it("writes coherent owner images that advance while a peer process commits paired updates and checkpoints", async () => {
  const { path, database, destination } = await openOwner("owner-image-peer");
  database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  database.authority.runs.enqueue(runRecordOf({ seed: 1, workflow: "person-lookup" }));
  database.authority.runs.enqueue(runRecordOf({ seed: 2, workflow: "person-lookup" }));
  const writer = spawn(process.execPath, ["--input-type=commonjs", "-e", peerWriter, path], { stdio: ["pipe", "pipe", "pipe"] });
  let acknowledged = 0, errors = "";
  writer.stdout.setEncoding("utf8");
  writer.stdout.on("data", (chunk: string) => {
    const last = chunk.trim().split("\n").at(-1);
    if (last !== undefined && /^\d+$/u.test(last)) acknowledged = Number(last);
  });
  writer.stderr.on("data", chunk => { errors += String(chunk); });
  const exited = new Promise<number | null>(resolve => { writer.once("exit", resolve); });
  cleanups.push(() => { if (writer.exitCode === null) writer.kill(); });
  const owner = readImage(path).cookie;
  let previous = 0;
  for (let index = 0; index < 10; index += 1) {
    const deadline = Date.now() + 10_000;
    while (acknowledged <= previous) {
      assert.ok(writer.exitCode === null && Date.now() < deadline, `peer writer stalled at ${String(acknowledged)}: ${errors}`);
      await new Promise(resolve => { setTimeout(resolve, 5); });
    }
    const seen = acknowledged, target = `${destination}.${String(index)}`;
    assert.ok(database.backup.writeCommittedImage(target));
    assert.deepEqual(readImage(target), { cookie: owner, quick: "ok" });
    const [first, second] = readPair(target);
    assert.equal(first, second);
    assert.ok(typeof first === "number" && first >= seen && first > previous, `image pair ${String(first)} after acknowledged ${String(seen)}`);
    previous = first;
  }
  writer.stdin.end();
  assert.equal(await exited, 0, errors);
});
