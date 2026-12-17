import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { createContentAddressedArtifactWriter } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { createServerVerifiedArtifactReader } from "../../../../src/backend/storage/artifacts/server-verified-artifact-reader.js";
import { ArtifactRefSchema, type ArtifactRef } from "../../../../src/models/artifacts/artifacts.js";
import { ARTIFACT_ROOT, SMALL_BYTES, collectBytes, collectNodeBytes, withWrittenArtifact, writeStoredEnvelope } from "./server-verified-artifact-reader.artifact-io.js";

function validEnvelope(ref: ArtifactRef, payloadBase64: string): string {
  return JSON.stringify({ ref, payloadBase64 });
}

interface RejectionCase {
  readonly label: string;
  readonly source?: Uint8Array;
  readonly envelope: (ref: ArtifactRef, payloadBase64: string) => string;
  readonly error: RegExp;
}

const REJECTION_CASES: readonly RejectionCase[] = [
  {
    label: "an unknown final envelope property",
    envelope: (ref, payloadBase64) => JSON.stringify({ ref, payloadBase64, unexpected: true }),
    error: /stored envelope has unknown properties/u,
  },
  {
    label: "malformed JSON",
    envelope: () => '{"ref":',
    error: /stored artifact JSON/u,
  },
  {
    label: "a trailing object comma",
    envelope: (ref, payloadBase64) => `{"ref":${JSON.stringify(ref)},"payloadBase64":${JSON.stringify(payloadBase64)},}`,
    error: /stored artifact JSON expected a string/u,
  },
  {
    label: "a mismatched nested unknown value",
    envelope: (ref, payloadBase64) => `{"ref":${JSON.stringify(ref)},"unknown":[{"x":[}],"payloadBase64":${JSON.stringify(payloadBase64)}}`,
    error: /stored artifact JSON/u,
  },
  {
    label: "a noncanonical base64 length",
    envelope: (ref, payloadBase64) => validEnvelope(ref, payloadBase64.slice(0, -1)),
    error: /non-canonical base64 length/u,
  },
  {
    label: "noncanonical base64 padding bits",
    source: Uint8Array.of(0x00),
    envelope: (ref) => validEnvelope(ref, "AB=="),
    error: /invalid base64 padding/u,
  },
  {
    label: "a stored reference id mismatch",
    envelope: (ref, payloadBase64) => validEnvelope(ArtifactRefSchema.parse({
      ...ref,
      id: "00000000-0000-4000-8000-000000000001",
    }), payloadBase64),
    error: /metadata does not match stored content/u,
  },
  {
    label: "a stored reference digest mismatch",
    envelope: (ref, payloadBase64) => validEnvelope(
      ArtifactRefSchema.parse({ ...ref, sha256: "0".repeat(64) }),
      payloadBase64,
    ),
    error: /metadata does not match stored content/u,
  },
  {
    label: "a stored reference byte-count mismatch",
    envelope: (ref, payloadBase64) => validEnvelope({ ...ref, bytes: ref.bytes + 1 }, payloadBase64),
    error: /metadata does not match stored content/u,
  },
  {
    label: "a stored reference media-type mismatch",
    envelope: (ref, payloadBase64) => validEnvelope({ ...ref, mediaType: "text/plain" }, payloadBase64),
    error: /metadata does not match stored content/u,
  },
  {
    label: "a truncated payload",
    envelope: (ref) => validEnvelope(ref, "ABB/gA=="),
    error: /byte length does not match stored content/u,
  },
  {
    label: "an oversized payload",
    envelope: (ref) => validEnvelope(ref, "ABB/gP8B"),
    error: /exceeds its authoritative byte size/u,
  },
];

async function expectVerifyAndPrepareToReject(
  workspace: string,
  ref: ArtifactRef,
  error: RegExp,
): Promise<void> {
  for (const operation of ["verify", "prepare"] as const) {
    const closed: Array<Readonly<{ kind: string; fd: number }>> = [];
    const reader = createServerVerifiedArtifactReader({
      admission: RuntimeAdmission.issue.syntheticRoots(join(workspace, ".tracker/data"), join(workspace, ARTIFACT_ROOT)),
      observeHandleClosed(kind, handle) {
        closed.push(Object.freeze({ kind, fd: handle.fd }));
      },
    });
    await assert.rejects(reader[operation](ref), error);
    assert.deepEqual(
      closed.map(({ kind }) => kind).toSorted(),
      (operation === "verify" ? ["snapshot", "source"] : ["prepared", "snapshot", "source"]),
      `${operation} must close every transient handle on malformed input`,
    );
    assert.ok(closed.every(({ fd }) => fd === -1), `${operation} must report only closed handles`);
    assert.deepEqual(
      await readdir(join(workspace, ".tracker/data", "scratch")),
      [],
      `${operation} must leave no named scratch residue`,
    );
  }
}

describe("server verified artifact reader", () => {
  it("verify and prepare accept the existing JSON language with final duplicate members", async () => {
    await withWrittenArtifact(Uint8Array.from([0x41, 0x42, 0x43, 0xfb, 0xef]), async ({ workspace, ref }) => {
      await writeStoredEnvelope(workspace, ref, `\n\t{
        "ref": { "id": false },
        "payloadBase64": null,
        "\\u0070ayloadBase64": "QU\\u004aD\\u002b\\u002b8\\u003d",
        "\\u0072ef": {
          "media\\u0054ype": "${ref.mediaType}",
          "bytes": 5e${"0".repeat(256)},
          "sha\\u003256": "${ref.sha256}",
          "id": "${ref.id}"
        }
      }\r\n`);
      let closed = 0;
      const reader = createServerVerifiedArtifactReader({
        admission: RuntimeAdmission.issue.syntheticRoots(join(workspace, ".tracker/data"), join(workspace, ARTIFACT_ROOT)),
        observeLeaseClosed: () => {
          closed += 1;
        },
      });

      const publicWriter = createContentAddressedArtifactWriter({
        admission: RuntimeAdmission.issue.syntheticRoots(join(workspace, ".tracker/data"), join(workspace, ARTIFACT_ROOT)),
      });
      assert.deepEqual(await collectNodeBytes(await publicWriter.open(ref)), Buffer.from("414243fbef", "hex"));

      await reader.verify(ref);
      const lease = await reader.prepare(ref);
      try {
        assert.deepEqual(await collectBytes(await lease.takeBody()), Buffer.from("414243fbef", "hex"));
        assert.equal(closed, 1);
      } finally {
        await lease.dispose();
      }
    });
  });

  it("accepts zero with an arbitrarily large JSON exponent without producing a non-finite value", async () => {
    await withWrittenArtifact(new Uint8Array(), async ({ workspace, ref }) => {
      await writeStoredEnvelope(
        workspace,
        ref,
        `{"payloadBase64":"","ref":{"id":"${ref.id}","sha256":"${ref.sha256}","bytes":0e9999,"mediaType":"${ref.mediaType}"}}`,
      );
      const reader = createServerVerifiedArtifactReader({ admission: RuntimeAdmission.issue.syntheticRoots(join(workspace, ".tracker/data"), join(workspace, ARTIFACT_ROOT)) });
      const publicWriter = createContentAddressedArtifactWriter({
        admission: RuntimeAdmission.issue.syntheticRoots(join(workspace, ".tracker/data"), join(workspace, ARTIFACT_ROOT)),
      });

      assert.deepEqual(await collectNodeBytes(await publicWriter.open(ref)), Buffer.alloc(0));
      await reader.verify(ref);
      const lease = await reader.prepare(ref);
      try {
        assert.deepEqual(await collectBytes(await lease.takeBody()), Buffer.alloc(0));
      } finally {
        await lease.dispose();
      }
    });
  });

  it("accepts a schema-valid media type without imposing a private parser length cap", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "hrauto-server-artifact-reader-"));
    try {
      const mediaType = `application/${"x".repeat(4_096)}`;
      const writer = createContentAddressedArtifactWriter({ admission: RuntimeAdmission.issue.syntheticRoots(join(workspace, ".tracker/data"), join(workspace, ARTIFACT_ROOT)) });
      const ref = await writer.put(SMALL_BYTES, { mediaType });
      const reader = createServerVerifiedArtifactReader({ admission: RuntimeAdmission.issue.syntheticRoots(join(workspace, ".tracker/data"), join(workspace, ARTIFACT_ROOT)) });

      assert.deepEqual(await collectNodeBytes(await writer.open(ref)), Buffer.from(SMALL_BYTES));
      await reader.verify(ref);
      const lease = await reader.prepare(ref);
      try {
        assert.deepEqual(await collectBytes(await lease.takeBody()), Buffer.from(SMALL_BYTES));
      } finally {
        await lease.dispose();
      }
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it.each(REJECTION_CASES)("strictly rejects $label", async ({ source = SMALL_BYTES, envelope, error }) => {
    await withWrittenArtifact(source, async ({ workspace, ref }) => {
      const payloadBase64 = Buffer.from(source).toString("base64");
      await writeStoredEnvelope(workspace, ref, envelope(ref, payloadBase64));
      const publicWriter = createContentAddressedArtifactWriter({
        admission: RuntimeAdmission.issue.syntheticRoots(join(workspace, ".tracker/data"), join(workspace, ARTIFACT_ROOT)),
      });

      await assert.rejects(publicWriter.open(ref));
      await expectVerifyAndPrepareToReject(workspace, ref, error);
    });
  });

  it("rejects deeply nested unknown JSON with file-backed parser state", async () => {
    await withWrittenArtifact(SMALL_BYTES, async ({ workspace, ref }) => {
      const depth = 65_600;
      const payloadBase64 = Buffer.from(SMALL_BYTES).toString("base64");
      await writeStoredEnvelope(
        workspace,
        ref,
        `{"ref":${JSON.stringify(ref)},"unknown":${"[".repeat(depth)}null${"]".repeat(depth)},"payloadBase64":${JSON.stringify(payloadBase64)}}`,
      );
      await expectVerifyAndPrepareToReject(workspace, ref, /stored envelope has unknown properties/u);
    });
  });
});
