import assert from "node:assert/strict";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { rename, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, it, vi } from "vitest";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { hasUnprovedSourceClosure } from "../../../../src/backend/storage/source-closure.js";
import { createArtifactSinkProjector } from "../../../../src/backend/storage/artifacts/artifact-sink-projector.js";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { createContentAddressedArtifactWriter } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { reclaimCrmArchiveStages } from "../../../../src/backend/storage/artifacts/crm-archive-stages.js";
import { createNamedFileOutputSink } from "../../../../src/backend/storage/artifacts/named-file-output-sink.js";
import { fixtureArtifactCollection } from "../../../support/fixtures/backend/artifact-collection.js";
import { update } from "../../../support/helpers/database-foundation/fixtures.js";

vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, rmdirSync: vi.fn(fs.rmdirSync), renameSync: vi.fn(fs.renameSync), mkdtempSync: vi.fn(fs.mkdtempSync) };
});
vi.mock("node:fs/promises", async original => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, rename: vi.fn(fs.rename), rmdir: vi.fn(fs.rmdir) };
});

afterEach(() => { vi.resetAllMocks(); });

async function fixture(twoStages = false) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "crm-claim-")), directory = join(root, "documents");
  const admission = RuntimeAdmission.issue.syntheticRoots(root, join(root, "artifacts"));
  const artifacts = createContentAddressedArtifactWriter({ admission });
  await artifacts.ready;
  const artifact = await artifacts.put(Buffer.from("archive"), { mediaType: "application/zip" });
  const names = twoStages ? ["archive.zip", "second.zip"] : ["archive.zip"];
  const value = await fixtureArtifactCollection(artifacts, names.map(relativePath => ({ relativePath, artifact })));
  const base = update();
  const row = { ...base, projectionId: "crm-run-archives", sinkId: `documents-file-${base.sourceRunId}`, payload: { ...base.payload, value } };
  const sink = createNamedFileOutputSink({ artifacts, documentsDirectory: () => directory });
  const lock = await sink.writerLockPath(row), stage = join(directory, `.relay-${row.outboxId}-0.tmp`);
  const reclaim = () => reclaimCrmArchiveStages(directory, row);
  const dead = () => {
    writeFileSync(stage, "owned", { mode: 0o600 });
    const { dev, ino } = lstatSync(stage, { bigint: true });
    const bytes = `2147483647\n${row.createdAt}\n${row.outboxId}\n${String(dev)}:${String(ino)}\n`;
    writeFileSync(lock, bytes, { mode: 0o600 });
    return bytes;
  };
  return { root, directory, row, sink, lock, stage, reclaim, dead, close() { admission.release(); rmSync(root, { recursive: true }); } };
}

it.each(["lock", "stage"] as const)("restores a replacement CRM %s swapped at dead writer removal", async target => {
  const f = await fixture();
  try {
    const record = f.dead(), path = f[target], moved = join(f.root, "moved");
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(renameSync).mockImplementation((source, claimed) => {
      if (source === path) {
        fs.renameSync(path, moved);
        writeFileSync(path, "foreign", { mode: 0o600, flag: "wx" });
      }
      fs.renameSync(source, claimed);
    });
    assert.throws(f.reclaim, new RegExp(`${target}-owner-changed`, "u"));
    assert.equal(readFileSync(path, "utf8"), "foreign");
    assert.equal(readFileSync(moved, "utf8"), target === "lock" ? record : "owned");
    if (target === "stage") assert.equal(readFileSync(f.lock, "utf8"), record);
  } finally { f.close(); }
});

it.each(["lock", "stage"] as const)("preserves both occupants when a CRM %s gains a link and restoration conflicts", async target => {
  const f = await fixture();
  try {
    f.dead();
    const path = f[target], other = join(f.root, "other");
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    let retained = "";
    vi.mocked(renameSync).mockImplementation((source, claimed) => {
      fs.renameSync(source, claimed);
      if (source !== path) return;
      retained = String(claimed);
      linkSync(retained, other);
      writeFileSync(path, "new occupant", { flag: "wx" });
    });
    assert.throws(f.reclaim, error => {
      assert.ok(error instanceof AggregateError);
      const failure: unknown = target === "stage" ? error.errors[0] : error;
      assert.ok(failure instanceof AggregateError);
      assert.match(String(failure.cause), /owner-changed/u);
      const restore: unknown = failure.errors[1];
      assert.ok(restore instanceof Error && "code" in restore && restore.code === "EEXIST");
      return true;
    });
    assert.equal(readFileSync(path, "utf8"), "new occupant");
    assert.deepEqual(readFileSync(retained), readFileSync(other));
  } finally { f.close(); }
});

it("stops a delayed CRM reclaimer before it moves the next writer's lock or stage", async () => {
  const f = await fixture();
  try {
    f.dead();
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const live = `${String(process.pid)}\n${f.row.createdAt}\n${f.row.outboxId}\n`;
    vi.mocked(mkdtempSync).mockImplementationOnce(prefix => {
      f.reclaim();
      writeFileSync(f.lock, live, { mode: 0o600, flag: "wx" });
      writeFileSync(f.stage, "next writer", { flag: "wx" });
      vi.mocked(renameSync).mockClear();
      return fs.mkdtempSync(prefix);
    });
    assert.throws(f.reclaim, /lock-owner-changed/u);
    assert.equal(vi.mocked(renameSync).mock.calls.length, 0);
    assert.equal(readFileSync(f.lock, "utf8"), live);
    assert.equal(readFileSync(f.stage, "utf8"), "next writer");
  } finally { f.close(); }
});

it("blocks another CRM claimant while the public lock name is vacant", async () => {
  const f = await fixture();
  try {
    f.dead();
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    let blocked = false;
    vi.mocked(renameSync).mockImplementation((source, claimed) => {
      fs.renameSync(source, claimed);
      if (source !== f.lock) return;
      assert.equal(existsSync(f.lock), false);
      assert.throws(f.reclaim, /lock-claim-busy/u);
      blocked = true;
    });
    f.reclaim();
    assert.equal(blocked, true);
    assert.equal(await f.sink.writerLockPath(f.row), f.lock);
  } finally { f.close(); }
});

function failingProjector(f: Awaited<ReturnType<typeof fixture>>, assertAvailable: () => never, writerLockPath = f.sink.writerLockPath.bind(f.sink)) {
  const unexpected = (): never => { throw new Error("unexpected authority mutation"); };
  return createArtifactSinkProjector({
    authority: {
      artifactOutbox: { get: () => f.row, listPending: () => [f.row], markProjected: unexpected },
      artifactSinkHeads: { get: () => undefined, record: unexpected },
      generatedArtifacts: { get: unexpected, publication: {
        assertAvailable, assertPrepared: unexpected, prepare: unexpected, fail: unexpected,
      } },
    },
    withAuthorityTransaction: unexpected, clock: manualClock(new Date(f.row.createdAt)),
    lockDir: join(f.root, "locks"), sinks: { "documents-file": { ...f.sink, writerLockPath } },
  });
}

it("refuses a CRM writer that selected its path before a live claim appeared", async () => {
  const f = await fixture();
  try {
    let admitted = false;
    const projector = failingProjector(f, () => { admitted = true; throw new Error("writer admitted"); }, async row => {
      const path = await f.sink.writerLockPath(row);
      mkdtempSync(`${path}.claim-${String(process.pid)}-`);
      return path;
    });
    await assert.rejects(projector.projectOutbox([f.row.outboxId]), /lock-claim-busy/u);
    assert.equal(admitted, false);
    assert.equal(existsSync(f.lock), false);
    assert.equal(existsSync(f.stage), false);
  } finally { f.close(); }
});

it("retains a substituted CRM lock and both failures when the projector releases its writer", async () => {
  const f = await fixture();
  try {
    const primary = new Error("projection interrupted");
    const projector = failingProjector(f, () => { throw primary; });
    mkdtempSync(`${f.lock}.claim-2147483647-`);
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(renameSync).mockImplementationOnce((source, claimed) => {
      assert.equal(source, f.lock);
      fs.renameSync(f.lock, join(f.root, "owned"));
      writeFileSync(f.lock, "other writer", { mode: 0o600, flag: "wx" });
      fs.renameSync(source, claimed);
    });
    await assert.rejects(projector.projectOutbox([f.row.outboxId]), error => {
      assert.ok(error instanceof AggregateError && hasUnprovedSourceClosure(error));
      assert.equal(error.errors[0], primary);
      assert.match(String(error.errors[1]), /artifact-sink-lock-custody-changed/u);
      return true;
    });
    assert.equal(readFileSync(f.lock, "utf8"), "other writer");
    assert.equal(readFileSync(join(f.root, "owned"), "utf8"), `${String(process.pid)}\n${f.row.createdAt}\n${f.row.outboxId}\n`);
  } finally { f.close(); }
});

it.each(["rename", "verification"] as const)("retains the named stage %s error when claim directory removal fails", async point => {
  const f = await fixture();
  try {
    const primary = new Error("rename failed"), cleanup = new Error("directory removal failed");
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(rename).mockImplementationOnce(async (source, target) => {
      if (point === "rename") throw primary;
      renameSync(f.stage, join(f.root, "original"));
      writeFileSync(f.stage, "replacement", { flag: "wx" });
      await fs.rename(source, target);
    });
    vi.mocked(rmdir).mockRejectedValueOnce(cleanup);
    const row = { ...f.row, projectionId: "batch-archive" };
    await assert.rejects(f.sink.project({ row, lockPath: await f.sink.writerLockPath(row), head: undefined, previousArtifact: undefined,
      assertCurrent: async () => {}, prepare() {}, assertPrepared() {} }), error => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.message, "named-file-output-claim-cleanup-failed");
      if (point === "rename") assert.equal(error.cause, primary);
      else assert.match(String(error.cause), /destination-collision/u);
      assert.deepEqual(error.errors, [error.cause, cleanup]);
      return true;
    });
    assert.equal(existsSync(join(f.directory, "archive.zip")), true);
    if (point === "verification") assert.equal(readFileSync(f.stage, "utf8"), "replacement");
  } finally { f.close(); }
});

it("stops dead writer cleanup on a rewritten lock and retains the earlier stage failure", async () => {
  const f = await fixture(true);
  try {
    const second = join(f.directory, `.relay-${f.row.outboxId}-1.tmp`);
    writeFileSync(second, "second", { mode: 0o600 });
    const { dev, ino } = lstatSync(second, { bigint: true });
    const record = f.dead() + `${String(dev)}:${String(ino)}\n`;
    writeFileSync(f.lock, record);
    const failure = new Error("stage rename failed");
    vi.mocked(renameSync).mockImplementationOnce(() => {
      writeFileSync(f.lock, "next writer");
      throw failure;
    });
    assert.throws(f.reclaim, error => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors[0], failure);
      assert.match(String(error.errors[1]), /lock-owner-changed/u);
      return true;
    });
    assert.equal(readFileSync(f.lock, "utf8"), "next writer");
    assert.equal(readFileSync(second, "utf8"), "second");
  } finally { f.close(); }
});

it("retains a rewritten CRM owner record at normal release", async () => {
  const f = await fixture();
  try {
    const primary = new Error("projection interrupted");
    const projector = failingProjector(f, () => { writeFileSync(f.lock, "next writer"); throw primary; });
    await assert.rejects(projector.projectOutbox([f.row.outboxId]), error => {
      assert.ok(error instanceof AggregateError && hasUnprovedSourceClosure(error));
      assert.equal(error.errors[0], primary);
      assert.match(String(error.errors[1]), /lock-custody-changed/u);
      return true;
    });
    assert.equal(readFileSync(f.lock, "utf8"), "next writer");
  } finally { f.close(); }
});

it("keeps the stage and directory errors when dead writer claim cleanup fails", async () => {
  const f = await fixture();
  try {
    const record = f.dead(), primary = new Error("rename failed"), cleanup = new Error("directory removal failed");
    vi.mocked(renameSync).mockImplementationOnce(() => { throw primary; });
    vi.mocked(rmdirSync).mockImplementationOnce(() => { throw cleanup; });
    assert.throws(f.reclaim, error => {
      assert.ok(error instanceof AggregateError);
      const failure: unknown = error.errors[0];
      assert.ok(failure instanceof AggregateError);
      assert.deepEqual(failure.errors, [primary, cleanup]);
      assert.equal(failure.cause, primary);
      return true;
    });
    assert.equal(readFileSync(f.stage, "utf8"), "owned");
    assert.equal(readFileSync(f.lock, "utf8"), record);
  } finally { f.close(); }
});

it("stops named stage cleanup after a fatal lock check even if the next check would pass", async () => {
  const f = await fixture(true);
  try {
    const primary = new Error("prepare failed"), lost = new Error("lock lost");
    let checks = 0, cleaning = false;
    await assert.rejects(f.sink.project({
      row: f.row, lockPath: f.lock, head: undefined, previousArtifact: undefined,
      prepare() { cleaning = true; throw primary; }, assertPrepared() {},
      async assertCurrent() { if (cleaning && ++checks === 1) throw lost; },
    }), error => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, [primary, lost]);
      return true;
    });
    assert.equal(checks, 1);
    assert.equal(readFileSync(f.stage, "utf8"), "archive");
    assert.equal(readFileSync(join(f.directory, `.relay-${f.row.outboxId}-1.tmp`), "utf8"), "archive");
  } finally { f.close(); }
});

it.each(["file", "stage"])("resumes an interrupted CRM %s claim without removing the published archive", async leaf => {
  const f = await fixture();
  try {
    f.dead();
    const published = join(f.directory, f.row.sourceRunId, "archive.zip");
    mkdirSync(dirname(published));
    linkSync(f.stage, published);
    const claim = mkdtempSync(leaf === "file" ? `${f.stage}.claim-2147483647-` : `${f.stage}.claim-`);
    renameSync(f.stage, join(claim, leaf));
    await f.sink.writerLockPath(f.row);
    assert.equal(existsSync(claim), false);
    assert.equal(existsSync(f.lock), false);
    assert.equal(readFileSync(published, "utf8"), "owned");
    assert.equal(lstatSync(published).nlink, 1);
  } finally { f.close(); }
});

it.each(["live", "foreign", "extra link", "occupied", "malformed"])("retains the CRM record and unresolved %s stage claim", async change => {
  const f = await fixture();
  try {
    const record = f.dead();
    const pid = change === "live" ? String(process.pid) : "2147483647";
    const claim = mkdtempSync(`${f.stage}.claim-${pid}-`), path = join(claim, change === "malformed" ? "other" : "file");
    renameSync(f.stage, path);
    if (change === "foreign") {
      renameSync(path, join(f.root, "owned"));
      writeFileSync(path, "foreign", { mode: 0o600 });
    }
    if (change === "extra link") linkSync(path, join(f.root, "extra"));
    if (change === "occupied") writeFileSync(f.stage, "other");
    assert.throws(f.reclaim, /stage-/u);
    assert.equal(readFileSync(f.lock, "utf8"), record);
    assert.equal(readFileSync(path, "utf8"), change === "foreign" ? "foreign" : "owned");
    if (change === "occupied") assert.equal(readFileSync(f.stage, "utf8"), "other");
  } finally { f.close(); }
});

it("restores a CRM stage when the owner record changes during its rename", async () => {
  const f = await fixture();
  try {
    f.dead();
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(renameSync).mockImplementationOnce((source, target) => {
      fs.renameSync(source, target);
      writeFileSync(f.lock, "next writer");
    });
    assert.throws(f.reclaim, /lock-owner-changed/u);
    assert.equal(readFileSync(f.stage, "utf8"), "owned");
    assert.equal(readFileSync(f.lock, "utf8"), "next writer");
  } finally { f.close(); }
});

it("keeps the CRM writer lock when async claim restoration collides", async () => {
  const f = await fixture();
  try {
    const primary = new Error("projection interrupted");
    const projector = failingProjector(f, () => {
      const claim = mkdtempSync(`${f.stage}.claim-`);
      writeFileSync(join(claim, "stage"), "retained");
      writeFileSync(f.stage, "competing");
      throw primary;
    });
    await assert.rejects(projector.projectOutbox([f.row.outboxId]), error => {
      assert.ok(error instanceof AggregateError && hasUnprovedSourceClosure(error));
      assert.equal(error.errors[0], primary);
      assert.match(String(error.errors[1]), /stage-claim/u);
      return true;
    });
    assert.equal(readFileSync(f.stage, "utf8"), "competing");
    assert.equal(readFileSync(f.lock, "utf8"), `${String(process.pid)}\n${f.row.createdAt}\n${f.row.outboxId}\n`);
  } finally { f.close(); }
});

it("restarts after a dead reclaimer moved a ZIP but never unlinked it", async () => {
  const f = await fixture();
  try {
    const record = f.dead(), unrelated = join(f.directory, ".relay-other-0.tmp");
    writeFileSync(unrelated, "unrelated");
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    let claimed = "";
    vi.mocked(mkdtempSync).mockImplementation(prefix => fs.mkdtempSync(
      String(prefix).startsWith(`${f.stage}.claim-`) ? `${f.stage}.claim-2147483647-` : prefix));
    vi.mocked(renameSync).mockImplementationOnce((source, target) => {
      fs.renameSync(source, target);
      claimed = String(target);
      throw new Error("interrupted after rename");
    });
    assert.throws(f.reclaim, error => {
      assert.ok(error instanceof AggregateError && error.cause instanceof AggregateError);
      assert.equal(error.cause.message, "named-file-output-claim-cleanup-failed");
      assert.match(String(error.cause.cause), /interrupted after rename/u);
      return true;
    });
    assert.equal(existsSync(f.stage), false);
    assert.equal(readFileSync(claimed, "utf8"), "owned");
    assert.equal(readFileSync(f.lock, "utf8"), record);
    vi.mocked(mkdtempSync).mockReset();
    f.reclaim();
    assert.equal(existsSync(dirname(claimed)), false);
    assert.equal(existsSync(f.lock), false);
    assert.equal(readFileSync(unrelated, "utf8"), "unrelated");
  } finally { f.close(); }
});
