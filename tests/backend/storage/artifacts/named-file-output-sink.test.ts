import { NamedFileArtifactOutputSchema } from "../../../../src/models/artifacts/artifacts.js";
import { forceExactFileMetadata } from "../../../support/helpers/exact-file-metadata.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, vi } from "vitest";
import * as identities from "../../../../src/backend/storage/file-identity.js";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { createContentAddressedArtifactWriter } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { ArtifactSinkConflictError } from "../../../../src/backend/storage/artifacts/artifact-sink.js";
import { createNamedFileOutputSink, type NamedFilePublicationPoint } from "../../../../src/backend/storage/artifacts/named-file-output-sink.js";
import { retainAuthoritySourceClosure } from "../../../../src/backend/storage/source-closure.js";
import { ArtifactOutboxStorageRecordSchema } from "../../../../src/models/artifacts/generated-artifact.js";
import type { ArtifactRef } from "../../../../src/models/artifacts/artifacts.js";
import { fixtureArtifactCollection } from "../../../support/fixtures/backend/artifact-collection.js";

async function fixture(fault?: (point: NamedFilePublicationPoint) => void) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "named-file-output-")), directory = join(root, "documents");
  const admission = RuntimeAdmission.issue.syntheticRoots(root, join(root, "artifacts"));
  const artifacts = createContentAddressedArtifactWriter({ admission }); await artifacts.ready;
  const bytes = Buffer.from("retained archive bytes"), artifact = await artifacts.put(bytes, { mediaType: "application/zip" });
  const runId = randomUUID(), fileName = "Onboarding Docs 2026-11-01 batch.zip";
  const row = ArtifactOutboxStorageRecordSchema.parse({ outboxId: randomUUID(), artifactId: randomUUID(), projectionId: "batch-archive", stableKeyFingerprint: "a".repeat(64),
    keyValues: [{ field: "archive.fileName", value: fileName }], sinkId: `documents-file-${runId}`, sourceRunId: runId, sourceNodeId: "archive", state: "pending",
    payload: { schemaHash: "b".repeat(64), value: NamedFileArtifactOutputSchema.parse({ artifact, fileName }) }, createdAt: "2026-11-01T12:00:00.000Z" });
  const sink = createNamedFileOutputSink({ artifacts, documentsDirectory: () => directory, ...(fault === undefined ? {} : { fault }) });
  let prepared: ArtifactRef | undefined;
  const request = { row, head: undefined, previousArtifact: undefined, lockPath: await sink.writerLockPath(row), assertCurrent: async () => admission.assertLive(),
    prepare(value: ArtifactRef) { prepared = value; }, assertPrepared(value: ArtifactRef) { assert.deepEqual(value, prepared); } };
  return { root, directory, bytes, artifact, artifacts, sink, request, path: join(directory, fileName), prepared: () => prepared,
    close() { admission.release(); rmSync(root, { recursive: true }); } };
}

it("publishes the exact retained artifact under its requested filename", async () => {
  const f = await fixture();
  try {
    assert.deepEqual(await f.sink.project(f.request), { contentSha256: f.artifact.sha256, artifact: f.artifact });
    assert.deepEqual(f.prepared(), f.artifact); assert.deepEqual(readFileSync(f.path), f.bytes);
    assert.deepEqual(readdirSync(f.directory), ["Onboarding Docs 2026-11-01 batch.zip"]);
  } finally { f.close(); }
});

async function collectionFixture(fault?: (point: NamedFilePublicationPoint) => void) {
  const f = await fixture(fault);
  const secondBytes = Buffer.from("second worksheet archive"), second = await f.artifacts.put(secondBytes, { mediaType: "application/zip" });
  const output = await fixtureArtifactCollection(f.artifacts, [
    { relativePath: "July 6/July 6.zip", artifact: f.artifact },
    { relativePath: "August 2/August 2.zip", artifact: second },
  ]);
  const row = ArtifactOutboxStorageRecordSchema.parse({ ...f.request.row, payload: { ...f.request.row.payload, value: output } });
  const request = { ...f.request, row, lockPath: await f.sink.writerLockPath(row) };
  return { ...f, output, request, secondBytes, firstPath: join(f.directory, "July 6", "July 6.zip"), secondPath: join(f.directory, "August 2", "August 2.zip") };
}

it("publishes both worksheet archives and prepares their immutable collection manifest", async () => {
  const f = await collectionFixture();
  try {
    assert.deepEqual(await f.sink.project(f.request), { contentSha256: f.output.artifact.sha256, artifact: f.output.artifact });
    assert.deepEqual(f.prepared(), f.output.artifact);
    assert.deepEqual(readFileSync(f.firstPath), f.bytes); assert.deepEqual(readFileSync(f.secondPath), f.secondBytes);
    assert.deepEqual(readdirSync(f.directory).sort(), ["August 2", "July 6"]);
  } finally { f.close(); }
});

it("publishes the full collection when the same outbox row retries after partial staging", async () => {
  const f = await collectionFixture();
  const failure = new Error("interrupted after the first file staged");
  let interrupted = false;
  const request = { ...f.request, async assertCurrent() {
    await f.request.assertCurrent();
    if (!interrupted && readdirSync(f.directory).filter(name => name.endsWith(".tmp")).length === 1) {
      interrupted = true;
      throw failure;
    }
  } };
  try {
    await assert.rejects(f.sink.project(request), error => error === failure);
    assert.equal(f.prepared(), undefined);
    assert.equal(existsSync(f.firstPath), false);
    assert.equal(existsSync(f.secondPath), false);
    assert.deepEqual(await f.sink.project(request), { contentSha256: f.output.artifact.sha256, artifact: f.output.artifact });
    assert.deepEqual(f.prepared(), f.output.artifact);
    assert.deepEqual(readFileSync(f.firstPath), f.bytes);
    assert.deepEqual(readFileSync(f.secondPath), f.secondBytes);
    assert.deepEqual(readdirSync(f.directory).sort(), ["August 2", "July 6"]);
  } finally { f.close(); }
});

it("keeps a foreign stage while releasing files staged by the failed attempt", async () => {
  const f = await collectionFixture();
  const foreignName = `.relay-${f.request.row.outboxId}-1.tmp`;
  const foreignPath = join(f.directory, foreignName);
  try {
    writeFileSync(foreignPath, "operator file", { flag: "wx" });
    await assert.rejects(f.sink.project(f.request), { code: "EEXIST" });
    assert.equal(f.prepared(), undefined);
    assert.deepEqual(readdirSync(f.directory), [foreignName]);
    assert.equal(readFileSync(foreignPath, "utf8"), "operator file");
  } finally { f.close(); }
});

it("preserves a substituted stage even when its bytes match", async () => {
  const f = await fixture(point => { if (point === "staged") replaceStage(); });
  const stage = join(f.directory, `.relay-${f.request.row.outboxId}-0.tmp`);
  const replaceStage = () => {
    renameSync(stage, join(f.root, "owned-stage"));
    writeFileSync(stage, f.bytes, { flag: "wx" });
  };
  try {
    await assert.rejects(f.sink.project(f.request), /staged-bytes-changed/u);
    assert.equal(f.prepared(), undefined);
    assert.deepEqual(readFileSync(stage), f.bytes);
  } finally { f.close(); }
});

it("preserves staged files when the pre-prepare failure reports unproved custody", async () => {
  const failure = retainAuthoritySourceClosure([new Error("close unproved")], { directory: {} });
  const f = await collectionFixture(point => { if (point === "staged") throw failure; });
  try {
    await assert.rejects(f.sink.project(f.request), error => error === failure);
    assert.equal(f.prepared(), undefined);
    assert.deepEqual(readdirSync(f.directory).sort(), [0, 1].map(index => `.relay-${f.request.row.outboxId}-${String(index)}.tmp`));
  } finally { f.close(); }
});

it("refuses a collection collision before publishing either worksheet", async () => {
  const f = await collectionFixture();
  try {
    mkdirSync(join(f.directory, "August 2")); writeFileSync(f.secondPath, "operator archive");
    await assert.rejects(f.sink.project(f.request), ArtifactSinkConflictError);
    assert.equal(f.prepared(), undefined); assert.equal(existsSync(f.firstPath), false);
    assert.equal(readFileSync(f.secondPath, "utf8"), "operator archive");
  } finally { f.close(); }
});

it.each(["staged", "prepared"] as const)("refuses a symlink parent introduced at %s before writing outside documents", async point => {
  let swap: () => void = () => { throw new Error("fixture not ready"); };
  const f = await collectionFixture(observed => { if (point === observed) swap(); });
  const outside = join(f.root, "outside"); mkdirSync(outside);
  swap = () => symlinkSync(outside, join(f.directory, "July 6"));
  try {
    await assert.rejects(f.sink.project(f.request), /directory-custody-changed/u);
    assert.deepEqual(readdirSync(outside), []); assert.equal(existsSync(f.secondPath), false);
  } finally { f.close(); }
});

it("refuses a manifest whose retained bytes disagree with the declared collection", async () => {
  const f = await collectionFixture();
  try {
    const artifact = await f.artifacts.put(Buffer.from("changed collection"), { mediaType: f.output.artifact.mediaType });
    const request = { ...f.request, row: { ...f.request.row, payload: { ...f.request.row.payload, value: { ...f.output, artifact } } } };
    await assert.rejects(f.sink.project(request), /collection-manifest-mismatch/u);
    assert.equal(f.prepared(), undefined); assert.equal(existsSync(f.firstPath), false); assert.equal(existsSync(f.secondPath), false);
  } finally { f.close(); }
});

it("refuses a racing collection destination without overwriting operator bytes", async () => {
  let race: () => void = () => { throw new Error("fixture not ready"); };
  const f = await collectionFixture(point => { if (point === "prepared") race(); });
  race = () => { mkdirSync(join(f.directory, "August 2")); writeFileSync(f.secondPath, "racing archive", { flag: "wx" }); };
  try {
    await assert.rejects(f.sink.project(f.request), ArtifactSinkConflictError);
    assert.deepEqual(f.prepared(), f.output.artifact); assert.equal(readFileSync(f.secondPath, "utf8"), "racing archive");
  } finally { f.close(); }
});

it.each(["identical", "different", "directory", "symlink"] as const)("refuses an existing %s destination before prepare", async kind => {
  const f = await fixture();
  try {
    if (kind === "directory") mkdirSync(f.path);
    else if (kind === "symlink") symlinkSync(join(f.root, "missing"), f.path);
    else writeFileSync(f.path, kind === "identical" ? f.bytes : "operator content");
    await assert.rejects(f.sink.project(f.request), ArtifactSinkConflictError);
    assert.equal(f.prepared(), undefined);
    if (kind === "identical" || kind === "different") assert.deepEqual(readFileSync(f.path), kind === "identical" ? f.bytes : Buffer.from("operator content"));
    assert.equal(readdirSync(f.directory).length, 1);
  } finally { f.close(); }
});

it("refuses a racing destination without overwriting it", async () => {
  let publish: () => void = () => { throw new Error("fixture not ready"); };
  const f = await fixture(point => { if (point === "prepared") publish(); });
  publish = () => writeFileSync(f.path, "racing operator content", { flag: "wx" });
  try {
    await assert.rejects(f.sink.project(f.request), ArtifactSinkConflictError);
    assert.deepEqual(readFileSync(f.path), Buffer.from("racing operator content"));
    assert.deepEqual(f.prepared(), f.artifact);
    assert.deepEqual(readFileSync(join(f.directory, `.relay-${f.request.row.outboxId}-0.tmp`)), f.bytes);
  } finally { f.close(); }
});

it("refuses changed staging before preparing or publishing the output", async () => {
  let tamper: () => void = () => { throw new Error("fixture not ready"); };
  const f = await fixture(point => { if (point === "staged") tamper(); });
  tamper = () => { const stage = readdirSync(f.directory).find(name => name.endsWith(".tmp")); assert.ok(stage); writeFileSync(join(f.directory, stage), "changed"); };
  try {
    await assert.rejects(f.sink.project(f.request), /staged-bytes-changed/u);
    assert.equal(existsSync(f.path), false); assert.equal(f.prepared(), undefined);
  } finally { f.close(); }
});

it.skipIf(process.platform !== "linux")("publishes named output with exact high file and directory IDs", async () => {
  const f = await fixture(), restore = forceExactFileMetadata(f.directory);
  try {
    assert.deepEqual(await f.sink.project(f.request), { contentSha256: f.artifact.sha256, artifact: f.artifact });
    assert.deepEqual(readFileSync(f.path), f.bytes);
    const inode = (1n << 54n) + (lstatSync(f.path, { bigint: true }).ino << 2n), directoryInode = (1n << 54n) + (lstatSync(f.directory, { bigint: true }).ino << 2n);
    const stage = join(f.directory, `.relay-${f.request.row.outboxId}-0.tmp`);
    for (const source of ["path", "descriptor"] as const) assert.ok(restore.observations.some(observation =>
      observation.path === stage && observation.source === source && observation.inode === inode), `missing exact stage ${source} identity`);
    assert.ok(restore.observations.some(observation => observation.path === f.directory && observation.inode === directoryInode));
  } finally { restore(); f.close(); }
});

for (const target of ["directory", "stage"] as const) it.skipIf(process.platform !== "linux")(`refuses an adjacent high-ID named output ${target} substitution`, async () => {
  let substituted = false;
  const f = await fixture(point => { if (point === "staged") substituted = true; });
  const restore = forceExactFileMetadata(f.directory, (path, info) => {
    if (substituted && (target === "directory" ? path === f.directory : path.endsWith(".tmp"))) { assert.equal(Number(info.ino), Number(info.ino + 1n)); info.ino += 1n; }
  });
  try {
    await assert.rejects(f.sink.project(f.request), target === "directory" ? /directory-custody-changed/u : /staged-bytes-changed/u);
    assert.equal(existsSync(f.path), false); assert.equal(f.prepared(), undefined);
  } finally { restore(); f.close(); }
});

it("refuses a linked CRM run folder before staging or publishing outside the configured root", async () => {
  const f = await collectionFixture();
  try {
    const row = { ...f.request.row, projectionId: "crm-run-archives" };
    const outside = join(f.root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(f.directory, row.sourceRunId), "junction");
    await assert.rejects(f.sink.project({ ...f.request, row, lockPath: await f.sink.writerLockPath(row) }), /directory-custody-changed/u);
    assert.deepEqual(readdirSync(outside), []);
    assert.deepEqual(readdirSync(f.directory), [row.sourceRunId]);
    assert.equal(f.prepared(), undefined);
  } finally { f.close(); }
});

it.each(["prepare", "published"] as const)("removes CRM stages after a %s failure without unlinking a published ZIP", async point => {
  const f = await collectionFixture(observed => {
    if (observed === point) throw new Error("interrupted");
  });
  try {
    const row = { ...f.request.row, projectionId: "crm-run-archives" };
    const request = { ...f.request, row, lockPath: await f.sink.writerLockPath(row) };
    if (point === "prepare") request.prepare = () => { throw new Error("interrupted"); };
    await assert.rejects(f.sink.project(request), /interrupted/u);
    assert.deepEqual(readdirSync(f.directory).filter(name => name.endsWith(".tmp")), []);
    const first = join(f.directory, row.sourceRunId, "July 6", "July 6.zip");
    assert.equal(existsSync(first), point === "published");
    if (point === "published") assert.deepEqual(readFileSync(first), f.bytes);
    assert.equal(existsSync(join(f.directory, row.sourceRunId, "August 2", "August 2.zip")), false);
  } finally { f.close(); }
});

it.each([false, true])("reclaims a dead CRM writer's stages on restart with a published link present %s", async linked => {
  const f = await collectionFixture();
  try {
    const row = { ...f.request.row, projectionId: "crm-run-archives" };
    const lock = await f.sink.writerLockPath(row);
    const stages = [f.bytes, f.secondBytes].map((bytes, index) => {
      const path = join(f.directory, `.relay-${row.outboxId}-${String(index)}.tmp`);
      writeFileSync(path, bytes, { mode: 0o600 });
      const { dev, ino } = lstatSync(path);
      return { path, entry: `${String(dev)}:${String(ino)}` };
    });
    const first = stages[0];
    assert.ok(first);
    const published = join(f.directory, row.sourceRunId, "July 6", "July 6.zip");
    if (linked) {
      mkdirSync(join(f.directory, row.sourceRunId, "July 6"), { recursive: true });
      linkSync(first.path, published);
    }
    writeFileSync(lock, `2147483647\n2026-11-01T12:00:00.000Z\n${row.outboxId}\n${stages.map(stage => stage.entry).join("\n")}\n`, { mode: 0o600 });
    const restarted = createNamedFileOutputSink({ artifacts: f.artifacts, documentsDirectory: () => f.directory });
    await restarted.writerLockPath(row);
    assert.equal(existsSync(lock), false);
    assert.ok(stages.every(stage => !existsSync(stage.path)));
    if (linked) {
      assert.deepEqual(readFileSync(published), f.bytes);
      assert.equal(existsSync(join(f.directory, row.sourceRunId, "August 2", "August 2.zip")), false);
    } else {
      await restarted.project({ ...f.request, row, lockPath: lock });
      assert.deepEqual(readFileSync(published), f.bytes);
    }
  } finally { f.close(); }
});

it("refuses a linked CRM output ancestor before creating the configured directory", async () => {
  const f = await collectionFixture();
  try {
    const row = { ...f.request.row, projectionId: "crm-run-archives" };
    const alias = join(f.root, "alias");
    symlinkSync(f.directory, alias, "junction");
    const sink = createNamedFileOutputSink({ artifacts: f.artifacts, documentsDirectory: () => join(alias, "new") });
    await assert.rejects(sink.writerLockPath(row), /symlink|reparse/u);
    assert.deepEqual(readdirSync(f.directory), []);
  } finally { f.close(); }
});

it("leaves a substituted CRM stage intact and removes the other owned stage", async () => {
  const f = await collectionFixture(point => { if (point === "staged") substitute(); });
  const row = { ...f.request.row, projectionId: "crm-run-archives" };
  const first = join(f.directory, `.relay-${row.outboxId}-0.tmp`);
  const substitute = () => {
    renameSync(first, join(f.root, "moved"));
    writeFileSync(first, "foreign", { flag: "wx" });
  };
  try {
    await assert.rejects(f.sink.project({ ...f.request, row, lockPath: await f.sink.writerLockPath(row) }), /staged-bytes-changed/u);
    assert.equal(readFileSync(first, "utf8"), "foreign");
    assert.equal(existsSync(join(f.directory, `.relay-${row.outboxId}-1.tmp`)), false);
    assert.equal(f.prepared(), undefined);
  } finally { f.close(); }
});

it("retains the dead CRM writer lock and cleans later stages when the first was replaced", async () => {
  const f = await collectionFixture();
  try {
    const row = { ...f.request.row, projectionId: "crm-run-archives" };
    const lock = await f.sink.writerLockPath(row);
    const first = join(f.directory, `.relay-${row.outboxId}-0.tmp`);
    const second = join(f.directory, `.relay-${row.outboxId}-1.tmp`);
    const entries = [first, second].map(path => {
      writeFileSync(path, f.bytes, { mode: 0o600 });
      const { dev, ino } = lstatSync(path, { bigint: true });
      return `${String(dev)}:${String(ino)}`;
    });
    const record = `2147483647\n2026-11-01T12:00:00.000Z\n${row.outboxId}\n${entries.join("\n")}\n`;
    writeFileSync(lock, record, { mode: 0o600 });
    renameSync(first, join(f.root, "moved"));
    writeFileSync(first, "foreign", { flag: "wx" });
    await assert.rejects(f.sink.writerLockPath(row), /stage-owner-changed/u);
    assert.equal(readFileSync(first, "utf8"), "foreign");
    assert.equal(existsSync(second), false);
    assert.equal(readFileSync(lock, "utf8"), record);
  } finally { f.close(); }
});

it.each(["replacement", "extra link"] as const)("refuses a CRM stage %s after publication without removing foreign data", async change => {
  const f = await collectionFixture(point => {
    if (point === "published" && !existsSync(other)) changeStage();
  });
  const row = { ...f.request.row, projectionId: "crm-run-archives" };
  const stage = join(f.directory, `.relay-${row.outboxId}-0.tmp`);
  const other = join(f.root, "other");
  const changeStage = () => {
    if (change === "replacement") {
      renameSync(stage, join(f.root, "moved"));
      writeFileSync(stage, "foreign", { flag: "wx" });
    }
    linkSync(stage, other);
  };
  try {
    await assert.rejects(f.sink.project({ ...f.request, row, lockPath: await f.sink.writerLockPath(row) }), /destination-collision/u);
    const expected = change === "replacement" ? Buffer.from("foreign") : f.bytes;
    assert.deepEqual(readFileSync(stage), expected);
    assert.deepEqual(readFileSync(other), expected);
    assert.deepEqual(readFileSync(join(f.directory, row.sourceRunId, "July 6", "July 6.zip")), f.bytes);
    assert.deepEqual(readFileSync(join(f.directory, row.sourceRunId, "August 2", "August 2.zip")), f.secondBytes);
    assert.equal(existsSync(join(f.directory, `.relay-${row.outboxId}-1.tmp`)), false);
  } finally { f.close(); }
});

it.each(["staged", "prepared", "directory-synced"] as const)("preserves a CRM replacement after the last stage stat at %s", async point => {
  let armed = false;
  const f = await collectionFixture(observed => {
    if (observed !== point) return;
    armed = true;
    if (point !== "directory-synced") throw new Error("interrupted");
  });
  const row = { ...f.request.row, projectionId: "crm-run-archives" }, status = identities.asyncFileStatus;
  const stage = join(f.directory, `.relay-${row.outboxId}-0.tmp`);
  let preserved = stage;
  const spy = vi.spyOn(identities, "asyncFileStatus").mockImplementation(async path => {
    const current = await status(path);
    if (armed && path === stage) {
      armed = false;
      renameSync(stage, join(f.root, "moved"));
      writeFileSync(stage, "foreign", { flag: "wx" });
      if (point === "directory-synced") linkSync(stage, join(f.root, "second-link"));
    }
    if (point === "staged" && path.startsWith(`${stage}.claim-`)) {
      preserved = path; writeFileSync(stage, "new occupant", { flag: "wx" });
    }
    return current;
  });
  try {
    await assert.rejects(f.sink.project({ ...f.request, row, lockPath: await f.sink.writerLockPath(row) }), point === "directory-synced" ? /destination-collision/u : /interrupted/u);
    assert.equal(readFileSync(preserved, "utf8"), "foreign");
    if (point === "staged") assert.equal(readFileSync(stage, "utf8"), "new occupant");
    assert.deepEqual(readFileSync(join(f.root, "moved")), f.bytes);
    assert.equal(existsSync(join(f.directory, `.relay-${row.outboxId}-1.tmp`)), false);
    if (point === "directory-synced") assert.deepEqual(readFileSync(join(f.directory, row.sourceRunId, "July 6", "July 6.zip")), f.bytes);
  } finally { spy.mockRestore(); f.close(); }
});
