import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { createContentAddressedArtifactWriter } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import type { ArtifactRef } from "../../../../src/models/artifacts/artifacts.js";

export const ARTIFACT_ROOT = ".tracker/data/artifacts";
export const SMALL_BYTES = Uint8Array.from([0x00, 0x10, 0x7f, 0x80, 0xff]);

export async function collectBytes(body: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  const reader = body.getReader();
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    chunks.push(chunk.value);
  }
  return Buffer.concat(chunks);
}

export async function collectNodeBytes(body: AsyncIterable<Uint8Array | string>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of body) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Uint8Array.from(chunk));
  }
  return Buffer.concat(chunks);
}

export async function withWrittenArtifact(
  bytes: Uint8Array,
  run: (fixture: Readonly<{ workspace: string; ref: ArtifactRef }>) => Promise<void>,
): Promise<void> {
  const workspace = await mkdtemp(join(tmpdir(), "hrauto-server-artifact-reader-"));
  try {
    const writer = createContentAddressedArtifactWriter({ admission: RuntimeAdmission.issue.syntheticRoots(join(workspace, ".tracker/data"), join(workspace, ARTIFACT_ROOT)) });
    const ref = await writer.put(bytes, { mediaType: "application/octet-stream" });
    await run(Object.freeze({ workspace, ref }));
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

export async function writeStoredEnvelope(workspace: string, ref: ArtifactRef, envelope: string): Promise<void> {
  await writeFile(join(workspace, ARTIFACT_ROOT, `${ref.sha256}.artifact`), envelope, "utf8");
}
