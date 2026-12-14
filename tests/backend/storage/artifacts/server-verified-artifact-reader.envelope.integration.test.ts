import assert from "node:assert/strict";
import filesystem, { mkdtemp, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { it, vi } from "vitest";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { createContentAddressedArtifactWriter } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import {
  createServerVerifiedArtifactReader,
  VerifiedArtifactOperationalError,
  VerifiedArtifactSourceMissingError,
} from "../../../../src/backend/storage/artifacts/server-verified-artifact-reader.js";

async function artifactFixture() {
  const root = await mkdtemp(join(tmpdir(), "relay-artifact-envelope-"));
  const admission = RuntimeAdmission.issue.syntheticRoots(join(root, "state"), join(root, "artifacts"));
  const writer = createContentAddressedArtifactWriter({ admission });
  return {
    admission,
    writer,
    async close() {
      admission.release();
      await rm(root, { recursive: true, force: true });
    },
  };
}

it("accepts escaped payload bytes across short reads", async () => {
  const fixture = await artifactFixture();
  const actualOpen = filesystem.open;
  let shortReads = 0;
  try {
    const bytes = Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff]);
    const ref = await fixture.writer.put(bytes, { mediaType: "application/octet-stream" });
    const path = join(fixture.admission.artifactRoot, `${ref.sha256}.artifact`);
    await writeFile(path, `{"payloadBase64":"\\u002f\\/////8=","ref":${JSON.stringify(ref)}}`);
    assert.deepEqual(await buffer(await fixture.writer.open(ref)), bytes);

    vi.spyOn(filesystem, "open").mockImplementation(async (...args) => {
      const handle = await actualOpen(...args);
      if (args[1] === "wx+") {
        const read = handle.read.bind(handle);
        Object.defineProperty(handle, "read", {
          async value(target: Buffer, offset: number, length: number, position: number) {
            const result = await read(target, offset, Math.min(length, 7), position);
            if (result.bytesRead === 7 && length > 7) shortReads += 1;
            return result;
          },
        });
      }
      return handle;
    });
    syncBuiltinESMExports();

    const reader = createServerVerifiedArtifactReader({ admission: fixture.admission });
    await reader.verify(ref);
    assert.ok(shortReads > 1);
    const beforePrepare = shortReads;
    const lease = await reader.prepare(ref);
    try {
      assert.deepEqual(await buffer(await lease.takeBody()), bytes);
      assert.ok(shortReads > beforePrepare);
    } finally {
      await lease.dispose();
    }
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    await fixture.close();
  }
});

it("rejects data after base64 padding across artifact reads", async () => {
  const fixture = await artifactFixture();
  try {
    const ref = await fixture.writer.put(Buffer.from("a"), { mediaType: "application/octet-stream" });
    await writeFile(
      join(fixture.admission.artifactRoot, `${ref.sha256}.artifact`),
      JSON.stringify({ ref, payloadBase64: "YQ==Yg==" }),
    );
    const reader = createServerVerifiedArtifactReader({ admission: fixture.admission });
    await assert.rejects(fixture.writer.open(ref), /invalid base64 payload/u);
    await assert.rejects(reader.verify(ref), /data after base64 padding/u);
    await assert.rejects(reader.prepare(ref), /data after base64 padding/u);
  } finally {
    await fixture.close();
  }
});

it("reports a missing artifact before opening scratch state", async () => {
  const fixture = await artifactFixture();
  try {
    const ref = await fixture.writer.put(Buffer.from("absent"), { mediaType: "application/octet-stream" });
    await rm(join(fixture.admission.artifactRoot, `${ref.sha256}.artifact`));
    const reader = createServerVerifiedArtifactReader({
      admission: fixture.admission,
      injectFault(point) { assert.fail(`unexpected artifact operation: ${point}`); },
    });
    await assert.rejects(fixture.writer.open(ref), { code: "ENOENT" });
    await assert.rejects(reader.verify(ref), VerifiedArtifactSourceMissingError);
    await assert.rejects(reader.prepare(ref), VerifiedArtifactSourceMissingError);
  } finally {
    await fixture.close();
  }
});

it("preserves both close failures and releases every transient handle", async () => {
  const fixture = await artifactFixture();
  const snapshotFailure = new Error("snapshot close failed");
  const preparedFailure = new Error("prepared close failed");
  const closed: Array<{ kind: string; fd: number }> = [];
  try {
    const ref = await fixture.writer.put(Buffer.from("artifact"), { mediaType: "application/octet-stream" });
    const reader = createServerVerifiedArtifactReader({
      admission: fixture.admission,
      injectFault(point) {
        if (point === "snapshot-close") throw snapshotFailure;
        if (point === "prepared-close") throw preparedFailure;
      },
      observeHandleClosed(kind, handle) {
        closed.push({ kind, fd: handle.fd });
      },
    });

    await assert.rejects(reader.prepare(ref), (error: unknown) => {
      assert.ok(error instanceof VerifiedArtifactOperationalError);
      assert.ok(error.cause instanceof AggregateError);
      const failures: readonly unknown[] = error.cause.errors;
      assert.equal(failures.length, 2);
      const [primary, cleanup] = failures;
      assert.ok(primary instanceof Error && cleanup instanceof Error);
      assert.equal(primary.cause, snapshotFailure);
      assert.equal(cleanup.cause, preparedFailure);
      assert.equal(error.cause.cause, primary);
      return true;
    });
    assert.deepEqual(closed, [
      { kind: "source", fd: -1 },
      { kind: "snapshot", fd: -1 },
      { kind: "prepared", fd: -1 },
    ]);
  } finally {
    await fixture.close();
  }
});

it("classifies a private snapshot failure separately from corrupt content", async () => {
  const fixture = await artifactFixture();
  try {
    const ref = await fixture.writer.put(Buffer.from("verified"), { mediaType: "application/octet-stream" });
    const fault = new Error("snapshot unavailable");
    const reader = createServerVerifiedArtifactReader({ admission: fixture.admission, injectFault(point) {
      if (point === "snapshot-sync") throw fault;
    } });
    await assert.rejects(reader.verify(ref), (error: unknown) => {
      assert.ok(error instanceof VerifiedArtifactOperationalError);
      assert.equal(error.cause, fault);
      return true;
    });
    await createServerVerifiedArtifactReader({ admission: fixture.admission }).verify(ref);
  } finally { await fixture.close(); }
});

it("rejects reads before source IO when scratch root initialization fails", async () => {
  const fixture = await artifactFixture();
  try {
    const ref = await fixture.writer.put(Buffer.from("verified"), { mediaType: "application/octet-stream" });
    await filesystem.mkdir(fixture.admission.stateRoot, { recursive: true });
    await writeFile(join(fixture.admission.stateRoot, "scratch"), "occupied");
    const reads: string[] = [];
    const reader = createServerVerifiedArtifactReader({ admission: fixture.admission, observeIo: kind => reads.push(kind) });
    await assert.rejects(reader.prepare(ref), VerifiedArtifactOperationalError);
    await assert.rejects(reader.ready, /must be a directory/u);
    assert.deepEqual(reads, []);
  } finally { await fixture.close(); }
});
