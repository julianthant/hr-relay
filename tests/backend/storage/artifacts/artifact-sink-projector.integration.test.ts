import { afterAll, describe, it, vi } from "vitest";
import { forceExactFileMetadata } from "../../../support/helpers/exact-file-metadata.js";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import assert from "node:assert/strict";
import { existsSync,lstatSync,readFileSync,readdirSync,realpathSync,rmSync,symlinkSync,writeFileSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { createNamedFileOutputSink } from "../../../../src/backend/storage/artifacts/named-file-output-sink.js";
import { hasUnprovedSourceClosure } from "../../../../src/backend/storage/source-closure.js";
import { fixtureArtifactCollection } from "../../../support/fixtures/backend/artifact-collection.js";
import { join } from "node:path";
import { ArtifactSinkBusyError,createArtifactSinkProjector,type ArtifactSinkProjectorOptions } from "../../../../src/backend/storage/artifacts/artifact-sink-projector.js";
import { createContentAddressedArtifactWriter } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { createXlsxRetentionSink,type PublicationFaultPoint } from "../../../../src/backend/storage/artifacts/xlsx-retention-sink.js";
import type { ArtifactRef } from "../../../../src/models/artifacts/artifacts.js";
import { foundationFixture,id,NOW,update } from "../../../support/helpers/database-foundation/fixtures.js";
import { AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";

vi.mock("node:fs/promises", async original => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, unlink: vi.fn(fs.unlink) };
});

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());

async function fixture() {
  const f = await foundationFixture({ profileFixture: profileFixtures.create });
  const artifacts = createContentAddressedArtifactWriter({ admission: f.profile.admission });
  await artifacts.ready;
  const path = join(f.root, "retention.xlsx");
  const make = (db = f.db, fault?: (point: PublicationFaultPoint) => void | Promise<void>, settlementFault?: ArtifactSinkProjectorOptions["fault"], destination = path) => createArtifactSinkProjector({
    authority: db.authority, withAuthorityTransaction: work => db.withAuthorityTransaction(work),
    sinks: { "xlsx-retention": createXlsxRetentionSink({ workbookPath: destination, artifacts, ...(fault === undefined ? {} : { fault }) }) },
    lockDir: join(f.root, "locks"), clock: f.clock, ...(settlementFault === undefined ? {} : { fault: settlementFault }),
  });
  const read = async (ref: ArtifactRef) => {
    const chunks: Buffer[] = [];
    for await (const chunk of await artifacts.open(ref)) {
      assert.ok(chunk instanceof Uint8Array);
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  };
  const file = () => { const record = f.db.authority.generatedArtifacts.get("sink:xlsx-retention"); assert.ok(record); return record; };
  const seed = async () => {
    f.db.authority.artifactOutbox.insert(update(1));
    await make().projectOutbox([id(1)]);
    const version = file().versions[0]; assert.equal(version?.state, "verified");
    if (version?.state !== "verified") throw new Error("missing verified fixture version");
    return { ref: version.artifact, bytes: readFileSync(path), head: file().head };
  };
  return { ...f, artifacts, path, make, read, file, seed };
}

it("recovers a restored public CRM stage after prepare and one cleanup unlink fail", async () => {
  const f = await fixture();
  try {
    const directory = join(realpathSync(f.root), "documents");
    const artifact = await f.artifacts.put(Buffer.from("archive"), { mediaType: "application/zip" });
    const value = await fixtureArtifactCollection(f.artifacts, [{ relativePath: "archive.zip", artifact }]);
    const base = update(), sinkId = `documents-file-${base.sourceRunId}`;
    const row = { ...base, projectionId: "crm-run-archives", sinkId, payload: { ...base.payload, value } };
    const { artifactOutbox, artifactSinkHeads, generatedArtifacts } = f.db.authority;
    artifactOutbox.insert(row);
    const sink = createNamedFileOutputSink({ artifacts: f.artifacts, documentsDirectory: () => directory });
    const lock = await sink.writerLockPath(row), stage = join(directory, `.relay-${row.outboxId}-0.tmp`);
    const foreign = `.relay-${row.outboxId}-0.tmp.backup`, other = ".relay-other-0.tmp";
    for (const name of [foreign, other]) writeFileSync(join(directory, name), name);
    const primary = new Error("prepare failed"), cleanup = new Error("cleanup unlink failed");
    const prepare = vi.fn(generatedArtifacts.publication.prepare).mockImplementationOnce(() => {
      vi.mocked(unlink).mockImplementationOnce(async path => {
        assert.ok(String(path).startsWith(`${stage}.claim-`));
        throw cleanup;
      });
      throw primary;
    });
    const projector = createArtifactSinkProjector({
      authority: { artifactOutbox, artifactSinkHeads, generatedArtifacts: {
        get: generatedArtifacts.get, publication: { ...generatedArtifacts.publication, prepare },
      } },
      withAuthorityTransaction: work => f.db.withAuthorityTransaction(work),
      clock: f.clock, lockDir: join(f.root, "locks"), sinks: { "documents-file": sink },
    });
    const project = () => projector.projectOutbox([row.outboxId]);
    await assert.rejects(project(), error => {
      assert.ok(error instanceof AggregateError && hasUnprovedSourceClosure(error));
      const failure: unknown = error.errors[0];
      assert.ok(failure instanceof AggregateError);
      assert.deepEqual(failure.errors, [primary, cleanup]);
      assert.match(String(error.errors[1]), /stage-claim-unresolved/u);
      return true;
    });
    assert.equal(artifactOutbox.get(row.outboxId)?.state, "pending");
    assert.equal(readFileSync(stage, "utf8"), "archive");
    assert.equal(readdirSync(directory).some(name => name.includes(".claim-")), false);
    const { dev, ino } = lstatSync(stage, { bigint: true });
    const proof = `\n${NOW}\n${row.outboxId}\n${String(dev)}:${String(ino)}\n`;
    assert.equal(readFileSync(lock, "utf8"), String(process.pid) + proof);
    await assert.rejects(project(), ArtifactSinkBusyError);
    writeFileSync(lock, "2147483647" + proof);
    assert.deepEqual(await project(), { projected: 1 });
    assert.deepEqual(await project(), { projected: 0 });
    assert.equal(artifactSinkHeads.get(sinkId)?.generation, 1);
    assert.deepEqual(readdirSync(directory).sort(), [foreign, other, row.sourceRunId].sort());
    for (const name of [foreign, other]) assert.equal(readFileSync(join(directory, name), "utf8"), name);
    const published = join(directory, row.sourceRunId);
    assert.deepEqual(readdirSync(published), ["archive.zip"]);
    assert.equal(readFileSync(join(published, "archive.zip"), "utf8"), "archive");
  } finally { vi.mocked(unlink).mockReset(); await f.dispose(); }
});

it.skipIf(process.platform !== "linux")("projects with exact high-ID lock and parent custody", async () => {
  const f = await fixture(), lockPath = join(f.root, ".retention.xlsx.writer.lock");
  const restore = forceExactFileMetadata(f.root);
  try {
    f.db.authority.artifactOutbox.insert(update(1));
    assert.deepEqual(await f.make().projectOutbox([id(1)]), { projected: 1 });
    assert.equal(existsSync(lockPath), false);
    const captured = restore.observations.find(observation => observation.path === lockPath && observation.source === "descriptor");
    assert.ok(captured); assert.ok(captured.inode > 2n ** 53n);
    assert.ok(restore.observations.some(observation => observation.path === lockPath && observation.source === "path" && observation.inode === captured.inode));
    const parentInode = (1n << 54n) + (lstatSync(f.root, { bigint: true }).ino << 2n);
    assert.ok(restore.observations.some(observation => observation.path === f.root && observation.inode === parentInode));
    assert.equal(f.db.authority.artifactOutbox.get(id(1))?.state, "projected");
  } finally { restore(); await f.dispose(); }
});

for (const target of ["lock", "parent"] as const) it.skipIf(process.platform !== "linux")(`refuses an adjacent high-ID projector ${target} substitution before publication`, async () => {
  const f = await fixture(), lockPath = join(f.root, ".retention.xlsx.writer.lock");
  let captured = false;
  const restore = forceExactFileMetadata(f.root, (path, info, source) => {
    if (path === lockPath && source === "descriptor") captured = true;
    if (captured && source === "path" && path === (target === "lock" ? lockPath : f.root)) { assert.equal(Number(info.ino), Number(info.ino + 1n)); info.ino += 1n; }
  });
  try {
    f.db.authority.artifactOutbox.insert(update(1));
    await assert.rejects(f.make().projectOutbox([id(1)]), error => error instanceof AggregateError
      && error.errors.some(cause => cause instanceof Error && cause.message === "artifact-sink-lock-custody-changed"));
    assert.equal(captured, true); assert.equal(existsSync(lockPath), true); assert.equal(existsSync(f.path), false);
    assert.equal(f.db.authority.artifactOutbox.get(id(1))?.state, "pending");
  } finally { restore(); await f.dispose(); }
});

describe("G ordered publication and durable intent", () => {
  it("preserves two independent enqueues and a later enqueue while one destination writer is active", async () => {
    const f = await fixture();
    const second = AuthorityDatabase.open({ path: f.path.replace("retention.xlsx", "state.db"), busyTimeoutMs: 250, migrationOwner: "g-second" }, { clock: f.clock });
    try {
      f.db.authority.artifactOutbox.insert(update(1));
      second.authority.artifactOutbox.insert(update(2));
      let reached = false;
      const writer = f.make(f.db, async point => {
        if (point !== "after-prepare") return;
        reached = true;
        assert.equal(second.authority.generatedArtifacts.get("sink:xlsx-retention")?.state, "writing");
        second.authority.artifactOutbox.insert(update(3));
        await assert.rejects(f.make(second).projectOutbox([id(1)]), ArtifactSinkBusyError);
      });
      await writer.projectOutbox([id(1)]);
      assert.equal(reached, true);
      assert.deepEqual(second.authority.artifactOutbox.listPending().map(r => r.outboxId), [id(2), id(3)]);
      assert.equal(f.file().state, "pending");
      assert.equal(f.file().prepared, null);
      await f.make(second).projectOutbox([id(2), id(3)]);
      const latest = readFileSync(f.path);
      assert.equal(f.file().state, "ready");
      assert.equal(f.file().head?.generation, 3);
      assert.deepEqual(await f.make().projectOutbox([id(1)]), { projected: 0 });
      assert.deepEqual(readFileSync(f.path), latest);
    } finally { second.close(); await f.dispose(); }
  });

  const windows = ["before-stage", "after-stage", "after-stage-sync", "after-prepare", "before-replace", "after-replace", "after-directory-sync", "before-settlement", "after-head", "after-ack", "settle-batch"] as const;
  for (const window of windows) it(`retains exact intent and old immutable bytes across ${window} failure and restart`, async () => {
    const f = await fixture();
    try {
      const old = await f.seed();
      f.db.authority.artifactOutbox.insert(update(2));
      const fail = (point: string) => { if (point === window) throw new Error(`fault:${window}`); };
      await assert.rejects(f.make(f.db, fail, fail).projectOutbox([id(2)], () => fail("settle-batch")), new RegExp(`fault:${window}`, "u"));
      assert.equal(f.file().state, "failed");
      assert.equal(f.file().prepared?.updateId, id(2));
      assert.deepEqual(f.file().head, old.head);
      assert.equal(f.db.authority.artifactOutbox.get(id(2))?.state, "pending");
      assert.deepEqual(await f.read(old.ref), old.bytes);
      const intended = f.file().prepared; assert.ok(intended);
      assert.ok((await f.read(intended.artifact)).length > 0);
      const destination = readFileSync(f.path);
      const restarted = AuthorityDatabase.open({ path: join(f.root, "state.db"), busyTimeoutMs: 250, migrationOwner: "g-restart" }, { clock: f.clock });
      try {
        await assert.rejects(f.make(restarted).projectOutbox([id(2)]), /prepared-conflict/u);
        restarted.authority.artifactOutbox.insert(update(3));
        await assert.rejects(f.make(restarted).projectOutbox([id(3)]), /out-of-order/u);
        assert.deepEqual(readFileSync(f.path), destination);
        assert.deepEqual(restarted.authority.generatedArtifacts.get("sink:xlsx-retention")?.prepared, intended);
      } finally { restarted.close(); }
      assert.equal(existsSync(join(f.root, ".retention.xlsx.writer.lock")), false);
    } finally { await f.dispose(); }
  });

  it("refuses staged corruption before replacing the verified destination", async () => {
    const f = await fixture();
    try {
      const old = await f.seed(); f.db.authority.artifactOutbox.insert(update(2));
      await assert.rejects(f.make(f.db, point => {
        if (point === "after-stage-sync") writeFileSync(`${f.path}.tmp-${id(2)}`, "corrupt staged bytes");
      }).projectOutbox([id(2)]), /staged-bytes-conflict/u);
      assert.deepEqual(readFileSync(f.path), old.bytes);
      assert.deepEqual(await f.read(old.ref), old.bytes);
      assert.equal(f.file().prepared?.updateId, id(2));
    } finally { await f.dispose(); }
  });

  it("detects an external edit during publication without replacing it or losing the last good version", async () => {
    const f = await fixture();
    try {
      const old = await f.seed(); f.db.authority.artifactOutbox.insert(update(2));
      await assert.rejects(f.make(f.db, point => { if (point === "before-replace") writeFileSync(f.path, "external edit"); }).projectOutbox([id(2)]), /destination-changed-before-replace/u);
      assert.equal(readFileSync(f.path, "utf8"), "external edit");
      assert.equal(f.file().state, "conflict");
      assert.deepEqual(f.file().head, old.head);
      assert.deepEqual(await f.read(old.ref), old.bytes);
    } finally { await f.dispose(); }
  });

  it("refuses stale preparation, divergent settlement and acknowledgement outside the exact head transaction", async () => {
    const f = await fixture();
    try {
      const old = await f.seed(); f.db.authority.artifactOutbox.insert(update(2));
      const a = f.db.authority;
      assert.throws(() => a.generatedArtifacts.publication.prepare({ sinkId: "xlsx-retention", updateId: id(2), expectedGeneration: 0, artifact: old.ref }), /generation-conflict/u);
      a.generatedArtifacts.publication.prepare({ sinkId: "xlsx-retention", updateId: id(2), expectedGeneration: 1, artifact: old.ref });
      a.generatedArtifacts.publication.assertPrepared({ sinkId: "xlsx-retention", updateId: id(2), expectedGeneration: 1, artifact: old.ref });
      assert.throws(() => a.generatedArtifacts.publication.assertPrepared({ sinkId: "xlsx-retention", updateId: id(2), expectedGeneration: 0, artifact: old.ref }), /generation-conflict/u);
      const generation = f.db.getMeta().authorityGeneration;
      assert.throws(() => f.db.withAuthorityTransaction(r => {
        r.artifactSinkHeads.record({ sinkId: "xlsx-retention", lastOutboxId: id(2), expectedGeneration: 1, artifact: { ...old.ref, id: id(99) }, contentSha256: old.ref.sha256, projectedAt: NOW });
      }), /prepared-identity-conflict/u);
      assert.throws(() => a.artifactOutbox.markProjected({ outboxId: id(2), projectedAt: NOW }), /ack-requires-exact-head/u);
      assert.equal(f.db.getMeta().authorityGeneration, generation);
      assert.deepEqual(f.file().head, old.head);
      assert.equal(f.file().prepared?.updateId, id(2));
    } finally { await f.dispose(); }
  });

  it("uses one destination fence through directory aliases and refuses a symlink destination", async () => {
    const f = await fixture();
    try {
      await f.seed(); f.db.authority.artifactOutbox.insert(update(2));
      const alias = `${f.root}-alias`; symlinkSync(f.root, alias);
      try {
        await f.make(f.db, async point => {
          if (point === "after-prepare") await assert.rejects(f.make(f.db, undefined, undefined, join(alias, "retention.xlsx")).projectOutbox([id(2)]), ArtifactSinkBusyError);
        }).projectOutbox([id(2)]);
        symlinkSync(f.path, join(f.root, "linked.xlsx"));
        f.db.authority.artifactOutbox.insert(update(3));
        await assert.rejects(f.make(f.db, undefined, undefined, join(f.root, "linked.xlsx")).projectOutbox([id(3)]), /symlink-destination-conflict/u);
      } finally { rmSync(alias); }
    } finally { await f.dispose(); }
  });

  it("refuses oversized metadata before committing any member of the producing transaction", async () => {
    const f = await fixture();
    try {
      const generation = f.db.getMeta().authorityGeneration;
      assert.throws(() => f.db.withAuthorityTransaction(r => {
        r.artifactOutbox.insert(update(1));
        r.artifactOutbox.insert({ ...update(2), payload: { ...update(2).payload, value: "x".repeat(8 * 1024 * 1024) } });
      }), /generated-artifact-metadata-limit/u);
      assert.equal(f.db.authority.generatedArtifacts.get("sink:xlsx-retention"), undefined);
      assert.equal(f.db.getMeta().authorityGeneration, generation);
      await f.seed();
      assert.equal(f.file().state, "ready");
    } finally { await f.dispose(); }
  });

  for (const damage of ["missing", "corrupt"] as const) it(`refuses publication when its retained current immutable version is ${damage}`, async () => {
    const f = await fixture();
    try {
      const old = await f.seed();
      f.db.authority.artifactOutbox.insert(update(2));
      const objectPath = join(f.profile.admission.artifactRoot, `${old.ref.sha256}.artifact`);
      const object = readFileSync(objectPath);
      if (damage === "missing") rmSync(objectPath); else writeFileSync(objectPath, "corrupt");
      await assert.rejects(f.make().projectOutbox([id(2)]));
      assert.deepEqual(readFileSync(f.path), old.bytes);
      assert.equal(f.file().prepared, null);
      assert.equal(f.file().state, "failed");
      assert.deepEqual(f.file().versions[0], { state: "verified", artifact: old.ref });
      writeFileSync(objectPath, object);
      await f.make().projectOutbox([id(2)]);
      assert.equal(f.file().state, "ready");
      assert.deepEqual(await f.read(old.ref), old.bytes);
    } finally { await f.dispose(); }
  });

  it("refuses missing or corrupt immutable old versions while keeping shared receipt references", async () => {
    const f = await fixture();
    try {
      const old = await f.seed(); f.db.authority.artifactOutbox.insert(update(2)); await f.make().projectOutbox([id(2)]);
      assert.deepEqual(await f.read(old.ref), old.bytes);
      assert.deepEqual(f.file().versions[0], { state: "verified", artifact: old.ref });
      const storedPath = join(f.profile.admission.artifactRoot, `${old.ref.sha256}.artifact`);
      const stored = readFileSync(storedPath); writeFileSync(storedPath, "corrupt");
      await assert.rejects(f.read(old.ref));
      writeFileSync(storedPath, stored); assert.deepEqual(await f.read(old.ref), old.bytes);
      rmSync(storedPath); await assert.rejects(f.read(old.ref), /ENOENT/u);
      assert.equal(f.file().versions.length, 2);
    } finally { await f.dispose(); }
  });
});

it("rolls back both head and acknowledgement after replacement and refuses replay", async () => {
  const f = await fixture();
  try {
    const old = await f.seed();
    f.db.authority.artifactOutbox.insert(update(2));
    const projector = f.make(f.db, undefined, point => {
      if (point === "after-ack") throw new Error("interrupt settlement");
    });
    await assert.rejects(projector.projectOutbox([id(2)]), /interrupt settlement/u);
    const replaced = readFileSync(f.path);
    assert.notDeepEqual(replaced, old.bytes);
    assert.deepEqual(f.file().head, old.head);
    assert.equal(f.db.authority.artifactOutbox.get(id(2))?.state, "pending");
    await assert.rejects(f.make().projectOutbox([id(2)]), /prepared-conflict/u);
    assert.deepEqual(readFileSync(f.path), replaced);
  } finally { await f.dispose(); }
});
