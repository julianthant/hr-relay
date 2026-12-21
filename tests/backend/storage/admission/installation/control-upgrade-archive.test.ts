import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, linkSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, it, vi } from "vitest";
import { z } from "zod";
import { RuntimeAdmission } from "../../../../../src/backend/storage/admission/admission.js";
import { RuntimeLifetimeLock } from "../../../../../src/backend/storage/admission/lifetime-lock.js";
import * as privatePath from "../../../../../src/backend/storage/private-path.js";
import { archiveBytes, archiveFileProof, completedControlUpgradeGroup, completedFirstControlUpgradeGroup, writeArchiveJson } from "../../../../support/fixtures/storage/completed-control-upgrade-archive.js";
import { stoppedLoginStore } from "../../../../support/fixtures/storage/stopped-login.js";

let workspace: string;
let lifetime: RuntimeLifetimeLock | undefined;
let stopped: ReturnType<typeof stoppedLoginStore>;
let directory: string;
let stage: string;
let installationId: string;

beforeEach(async () => {
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "control-upgrade-archive-")));
  lifetime = await RuntimeLifetimeLock.acquire(0);
  const machine = RuntimeAdmission.issue.acquireMachine(workspace, "exclusive", lifetime);
  const stateRoot = machine.stateRoot;
  machine.release();
  const control = join(workspace, ".tracker", "control");
  directory = join(control, "profile-control-upgrades");
  stage = join(control, ".login-removal.stage");
  stopped = stoppedLoginStore(stateRoot, workspace);
  installationId = stopped.current.installationId;
});

afterEach(async () => {
  try { await lifetime?.close(); }
  finally {
    lifetime = undefined;
    rmSync(workspace, { recursive: true, force: true });
  }
});

function convert() {
  assert.ok(lifetime);
  RuntimeAdmission.issue.acquireStoppedMachineControlMaintenance(workspace, lifetime).release();
}

const ArchiveJournalSchema = z.looseObject({ backup: z.looseObject({ archiveIdentity: z.string() }) });
const openArchive = () => privatePath.createPrivateDirectory(directory, { mode: 0o700 });

function identity() {
  const stop = new Error("captured login journal before writing");
  const write = privatePath.writePrivateStage;
  const capture = vi.spyOn(privatePath, "writePrivateStage").mockImplementation((path, bytes, mode) => {
    if (path !== stage) return write(path, bytes, mode);
    throw stop;
  });
  try {
    assert.throws(convert, error => error === stop);
    const journalWrite = capture.mock.calls.find(([path]) => path === stage);
    assert.ok(journalWrite);
    return ArchiveJournalSchema.parse(JSON.parse(Buffer.from(journalWrite[1]).toString("utf8"))).backup.archiveIdentity;
  } finally { capture.mockRestore(); }
}

function convertsPreservingArchive(before: ReturnType<typeof archiveBytes>) {
  convert();
  assert.deepEqual(JSON.parse(readFileSync(stopped.marker, "utf8")), { schemaVersion: 11 });
  assert.equal(existsSync(stopped.intent), false);
  assert.equal(existsSync(stage), false);
  assert.deepEqual(archiveBytes(directory), before);
}

function refuses(name: string, reason: string) {
  const before = archiveBytes(directory), marker = readFileSync(stopped.marker);
  assert.throws(convert, { message: `runtime-control: profile-control-upgrade-archive-${reason}: ${JSON.stringify(name)}` });
  assert.deepEqual(archiveBytes(directory), before);
  assert.deepEqual(readFileSync(stopped.marker), marker);
  assert.equal(existsSync(stopped.intent), false);
  assert.equal(existsSync(stage), false);
}

it("distinguishes an absent archive from an empty private archive", () => {
  const absent = identity();
  assert.match(absent, /^[0-9a-f]{64}$/u);
  openArchive();
  assert.notEqual(identity(), absent);
  convertsPreservingArchive({});
});

it("preserves the first completed receipt and its two before files", () => {
  openArchive();
  completedFirstControlUpgradeGroup(directory, installationId);
  const before = archiveBytes(directory);
  assert.match(identity(), /^[0-9a-f]{64}$/u);
  convertsPreservingArchive(before);
});

it.each([5, 6, 7, 8, 9, 10] as const)("preserves exact archive bytes for completed marker %i", marker => {
  openArchive();
  const group = completedControlUpgradeGroup(directory, installationId, marker), before = archiveBytes(directory);
  const observed = identity();
  assert.match(observed, /^[0-9a-f]{64}$/u);
  assert.equal(identity(), observed);
  assert.deepEqual(archiveBytes(directory), before);
  appendFileSync(group.receiptPath, " ");
  assert.notEqual(identity(), observed);
  convertsPreservingArchive(archiveBytes(directory));
});

it("checks retained references against the independently validated older group", () => {
  openArchive();
  const first = completedControlUpgradeGroup(directory, installationId, 6);
  const name = basename(first.receiptPath), file = archiveFileProof(first.receiptPath);
  const next = completedControlUpgradeGroup(directory, installationId, 10, { retained: [{ kind: "file", name, file }] });
  assert.match(identity(), /^[0-9a-f]{64}$/u);
  appendFileSync(first.receiptPath, " ");
  refuses(basename(next.receiptPath), "retained-mismatch");
});

it.each(["registryStage", "controlStage"] as const)("refuses mismatched and missing marker-10 %s proof", field => {
  openArchive();
  const { receipt, receiptPath } = completedControlUpgradeGroup(directory, installationId, 10);
  const name = basename(receiptPath);
  writeArchiveJson(receiptPath, { ...receipt, [field]: { ...receipt[field], digest: "0".repeat(64) } });
  refuses(name, "publication-mismatch");
  const { digest: _digest, ...stageIdentity } = receipt[field];
  writeArchiveJson(receiptPath, { ...receipt, [field]: stageIdentity });
  refuses(name, "invalid");
});

it.each(["registry", "control", "marker", "browser"])("names an orphan %s stage", role => {
  openArchive();
  const name = `${randomUUID()}.${role}.stage`;
  writeArchiveJson(join(directory, name), {});
  refuses(name, "interrupted-stage");
});

it("names the missing receipt for a partial group", () => {
  openArchive();
  const group = completedControlUpgradeGroup(directory, installationId, 9);
  unlinkSync(group.receiptPath);
  refuses(basename(group.receiptPath), "missing");
});

it("refuses an unrecognized archive entry", () => {
  openArchive();
  writeArchiveJson(join(directory, "other.json"), {});
  refuses("other.json", "unrecognized");
});

it.each([
  ["foreign installation", "foreign", () => ({ installationId: randomUUID() })],
  ["foreign operation", "operation-mismatch", () => ({ operationId: randomUUID() })],
  ["unsupported receipt", "invalid", () => ({ schemaVersion: 4 })],
  ["unfinished receipt", "incomplete", () => ({ phase: "backing-up" })],
  ["missing backup binding", "profile-membership", () => ({ backups: [] })],
  ["unknown source evidence", "invalid", () => ({ sourceEvidence: "{}" })],
] as const)("refuses a receipt with %s", (_case, reason, change) => {
  openArchive();
  const { receipt, receiptPath } = completedControlUpgradeGroup(directory, installationId, 10);
  writeArchiveJson(receiptPath, { ...receipt, ...change() });
  refuses(basename(receiptPath), reason);
});

it("refuses a changed before file by name", () => {
  openArchive();
  const { prefix } = completedControlUpgradeGroup(directory, installationId, 9), path = `${prefix}.marker.before.json`;
  appendFileSync(path, " ");
  refuses(basename(path), "before-mismatch");
});

it("names the missing verified authority directory", () => {
  openArchive();
  const { backupDirectory } = completedControlUpgradeGroup(directory, installationId, 10);
  rmSync(join(directory, backupDirectory), { recursive: true });
  refuses(backupDirectory, "missing");
});

it("refuses a verified authority row bound to another source database", () => {
  openArchive();
  const { receipt, receiptPath, backupDirectory } = completedControlUpgradeGroup(directory, installationId, 10);
  const [row] = receipt.backups ?? [];
  assert.ok(row);
  const verifiedBackup = { ...row.verifiedBackup, manifest: { ...row.verifiedBackup.manifest, sourceDatabaseIdentity: "f".repeat(64) } };
  writeArchiveJson(receiptPath, { ...receipt, backups: [{ ...row, verifiedBackup }] });
  refuses(backupDirectory, "authority-binding");
});

it.each(["database", "manifestPath", "timeline"] as const)("refuses changed %s bytes", field => {
  openArchive();
  const { archive, backupDirectory } = completedControlUpgradeGroup(directory, installationId, 10);
  assert.ok(archive);
  appendFileSync(field === "timeline" ? `${archive.database}.timeline.db` : archive[field], " ");
  refuses(backupDirectory, field === "manifestPath" ? "manifest-mismatch" : "invalid");
});

it("refuses same-byte replacement of the recorded before-file inode", () => {
  openArchive();
  const { prefix } = completedControlUpgradeGroup(directory, installationId, 9), path = `${prefix}.control.before.json`;
  const replacement = `${path}.replacement`;
  writeFileSync(replacement, readFileSync(path), { mode: 0o600 });
  unlinkSync(path);
  linkSync(replacement, path);
  unlinkSync(replacement);
  refuses(basename(path), "before-mismatch");
});
