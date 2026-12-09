import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it, vi } from "vitest";
import { AuthorityBackupService, backupLogPaths } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { inspectVerifiedBackupCopyReadOnly } from "../../../../src/backend/storage/sqlite/backup-inspection.js";
import { sealBackupLogsOffThread } from "../../../../src/backend/storage/sqlite/backup-inspection-worker.js";
import { AUTHORITY_APPLICATION_ID, CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/backend/storage/sqlite/migrations.js";
import { manualClock } from "../../../../src/rules/time/clock.js";

vi.mock("../../../../src/backend/storage/admission/admission-identity.js", () => ({ requireRuntimeAdmission: (input: unknown) => input }));
vi.mock("../../../../src/backend/storage/sqlite/backup-inspection.js", async actual => ({
  ...await actual<typeof import("../../../../src/backend/storage/sqlite/backup-inspection.js")>(), inspectVerifiedBackupCopyReadOnly: vi.fn(),
}));
vi.mock("../../../../src/backend/storage/sqlite/backup-inspection-worker.js", async actual => ({
  ...await actual<typeof import("../../../../src/backend/storage/sqlite/backup-inspection-worker.js")>(),
  copyLiveLogsOffThread: (_live: string, root: string) => Promise.resolve().then(() => {
    for (const name of ["timeline.db", "dashboard.db"]) writeFileSync(join(root, name), name, { mode: 0o600 });
  }),
  sealBackupLogsOffThread: vi.fn(() => Promise.resolve()),
}));

const reads = vi.hoisted(() => ({ log: [] as { path: string; manifests: number }[], directory: "" }));
vi.mock("node:fs", async actual => {
  const fs = await actual<typeof import("node:fs")>();
  return { ...fs, createReadStream: ((path: string, ...rest: unknown[]) => {
    if (reads.directory !== "") reads.log.push({ path: String(path), manifests: fs.readdirSync(reads.directory).filter(name => name.endsWith(".manifest.json")).length });
    return (fs.createReadStream as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof fs.createReadStream };
});

const roots: string[] = [];
afterEach(() => { reads.directory = ""; reads.log.length = 0; vi.mocked(inspectVerifiedBackupCopyReadOnly).mockReset(); for (const root of roots.splice(0)) rmSync(root, { recursive: true }); });

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "backup-verify-once-"))), directory = join(root, "backups", "authority");
  roots.push(root);
  for (const name of ["timeline.db", "dashboard.db"]) {
    const path = join(root, name);
    writeFileSync(path, "", { mode: 0o600 });
    using sidecar = new DatabaseSync(path);
    sidecar.exec("CREATE TABLE fixture (id INTEGER)");
  }
  const installationId = randomUUID(), profileId = randomUUID(), binding = { installationId, profileId };
  const admission = { stateRoot: root, profileBinding: binding,
    upgrade: { assertAuthorityBackupWrite: (path: string) => assert.equal(path, directory),
      authorityBackupExpectedSource: () => ({ kind: "profile" as const, binding }) }, checks: { assertStateRoot: () => undefined },
    copies: { verifiedReadOnlyCopy: () => ({ release: () => undefined }) } };
  const meta = { authorityGeneration: 7, schemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION };
  const source = { getMeta: () => meta, getSourceDatabaseIdentity: () => "unused",
    onlineBackupTo: (path: string) => { writeFileSync(path, "synthetic authority copy bytes", { mode: 0o600 }); return Promise.resolve(); } };
  const inspection = { applicationId: AUTHORITY_APPLICATION_ID, schemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION,
    installationId, profileId, pageCount: 1, authorityGeneration: 7, authorityContentFingerprint: "b".repeat(64),
    quickCheck: "ok", foreignKeyViolations: 0, invariantViolations: [], exactTableRegistry: true } as unknown as ReturnType<typeof inspectVerifiedBackupCopyReadOnly>;
  vi.mocked(inspectVerifiedBackupCopyReadOnly).mockReturnValue(inspection);
  // @ts-expect-error This unit test replaces issued admission and the native backup source.
  const service = new AuthorityBackupService(admission, source, { directory, purpose: "clean-shutdown" }, manualClock(new Date("2026-11-14T08:00:00.000Z")));
  return { service, directory, inspection };
}

it("reads a new quit-time backup's bytes twice and inspects it once, publishing its manifest only after the final bytes verified", async () => {
  const f = fixture();
  reads.directory = f.directory;
  const report = await f.service.request({ trigger: "graceful-drain", requiredGeneration: 7 });
  const manifest = report.manifests.at(-1); assert.ok(manifest);
  assert.equal(vi.mocked(inspectVerifiedBackupCopyReadOnly).mock.calls.length, 1);
  assert.equal(reads.log.filter(entry => /\.sqlite(?:\.tmp)?$/u.test(entry.path)).length, 2);
  assert.deepEqual(reads.log.map(read => read.manifests), [0, 0, 0, 0, 0, 0]);
  assert.deepEqual(readdirSync(f.directory).sort(),
    [manifest.backupFileName, `${manifest.backupFileName}.manifest.json`, ...backupLogPaths(manifest.backupFileName)].sort());
});

it("publishes no backup when its bytes change after the inspection", async () => {
  const f = fixture();
  vi.mocked(inspectVerifiedBackupCopyReadOnly).mockImplementation((_admission, path) => {
    writeFileSync(path, "replaced bytes after inspection", { mode: 0o600 });
    return f.inspection;
  });
  await assert.rejects(f.service.request({ trigger: "graceful-drain", requiredGeneration: 7 }), /does not match/u);
  assert.deepEqual(readdirSync(f.directory), []);
});

it("starts the quit-time log seal on its own thread before the copy's inspection holds the main thread", async () => {
  const f = fixture(), order: string[] = [];
  vi.mocked(sealBackupLogsOffThread).mockImplementationOnce(() => Promise.resolve().then(() => { order.push("seal started"); }));
  vi.mocked(inspectVerifiedBackupCopyReadOnly).mockImplementation(() => { order.push("inspection"); return f.inspection; });
  await f.service.request({ trigger: "graceful-drain", requiredGeneration: 7 });
  assert.deepEqual(order, ["seal started", "inspection"]);
});

it("publishes no backup when the log seal fails beside a valid inspection", async () => {
  const f = fixture();
  vi.mocked(sealBackupLogsOffThread).mockImplementationOnce(() => Promise.reject(new Error("log-seal-refused")));
  await assert.rejects(f.service.request({ trigger: "graceful-drain", requiredGeneration: 7 }), /log-seal-refused/u);
  assert.equal(vi.mocked(inspectVerifiedBackupCopyReadOnly).mock.calls.length, 1);
  assert.deepEqual(readdirSync(f.directory), []);
});

it("reports a failed copy inspection only after the log seal beside it has finished", async () => {
  const f = fixture(), order: string[] = [];
  vi.mocked(sealBackupLogsOffThread).mockImplementationOnce(() => new Promise(done => { setTimeout(done, 20); }).then(() => { order.push("seal finished"); }));
  vi.mocked(inspectVerifiedBackupCopyReadOnly).mockImplementation(() => { throw new Error("copy-inspection-refused"); });
  await assert.rejects(f.service.request({ trigger: "graceful-drain", requiredGeneration: 7 }), /copy-inspection-refused/u);
  assert.deepEqual(order, ["seal finished"]);
  assert.deepEqual(readdirSync(f.directory), []);
});
