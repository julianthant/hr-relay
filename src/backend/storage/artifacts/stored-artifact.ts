import { asyncFileStatus, asyncDescriptorStatus } from "../file-identity.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, realpath } from "node:fs/promises";
import { z } from "zod";
import { type RuntimeAdmission } from "../admission/admission.js";
import { ArtifactRefSchema, type ArtifactPutMetadata, type ArtifactRef } from "../../../models/artifacts/artifacts.js";

export class ArtifactReadClosureUnprovedError extends Error {
  readonly code = "ARTIFACT_READ_CLOSURE_UNPROVED";
  constructor(cause: unknown) { super(ERROR_CATALOG.ARTIFACT_READ_CLOSURE_UNPROVED.text, { cause }); this.name = "ArtifactReadClosureUnprovedError"; }
}

export const ARTIFACT_READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
export const StoredArtifactSchema = z.strictObject({
  ref: ArtifactRefSchema,
  payloadBase64: z.string(),
});

export type ArtifactWriteFaultStep =
  | "temp-written"
  | "temp-synced"
  | "published"
  | "directory-synced";

export interface ContentAddressedArtifactWriterOptions {
  readonly admission: RuntimeAdmission;
  readonly injectFault?: (step: ArtifactWriteFaultStep) => void;
}

export async function rejectSymlink(path: string, label: string): Promise<void> {
  try {
    const stat = await asyncFileStatus(path);
    if (stat.isSymbolicLink()) throw new Error(`${label} cannot be a symbolic link: ${path}`);
    if (!stat.isDirectory()) throw new Error(`${label} must be a directory: ${path}`);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}

export async function initializeArtifactRoot(admission: RuntimeAdmission): Promise<string> {
  admission.assertWritable();
  const root = admission.artifactRoot;
  admission.checks.assertArtifactRoot(root);
  await rejectSymlink(root, "rebuild artifact root");
  admission.assertReadable();
  await mkdir(root, { recursive: true, mode: 0o700 });
  admission.assertReadable();
  await realpath(root);
  admission.assertReadable();
  return root;
}

export function decodeStoredArtifact(input: unknown, expectedDigest: string): Readonly<{
  ref: ArtifactRef;
  bytes: Uint8Array;
}> {
  const stored = StoredArtifactSchema.parse(input);
  const bytes = Uint8Array.from(Buffer.from(stored.payloadBase64, "base64"));
  if (Buffer.from(bytes).toString("base64") !== stored.payloadBase64) {
    throw new Error(`artifact ${stored.ref.id} has invalid base64 payload`);
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== expectedDigest || stored.ref.sha256 !== expectedDigest) {
    throw new Error(`artifact ${stored.ref.id} content digest does not match ${expectedDigest}`);
  }
  if (stored.ref.bytes !== bytes.byteLength) {
    throw new Error(`artifact ${stored.ref.id} byte length does not match stored content`);
  }
  return Object.freeze({ ref: Object.freeze(stored.ref), bytes });
}

export async function readStoredArtifact(admission: RuntimeAdmission, path: string, expectedDigest: string) {
  admission.assertReadable();
  const handle = await open(path, ARTIFACT_READ_FLAGS);
  let outcome: { readonly kind: "read"; readonly text: string } | { readonly kind: "error"; readonly error: unknown };
  try {
    admission.assertReadable();
    if (!(await asyncDescriptorStatus(handle)).isFile()) throw new Error(`artifact ${expectedDigest} is not a regular file`);
    admission.assertReadable();
    outcome = { kind: "read", text: await handle.readFile("utf8") };
  } catch (error) { outcome = { kind: "error", error }; }
  try { await handle.close(); }
  catch (error) { throw new ArtifactReadClosureUnprovedError(outcome.kind === "read" ? error
    : new AggregateError([outcome.error, error], "Artifact read and closure failed")); }
  if (outcome.kind === "error") throw outcome.error;
  admission.assertReadable();
  const text = outcome.text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(`artifact ${expectedDigest} is not valid JSON`, { cause: error });
  }
  return decodeStoredArtifact(parsed, expectedDigest);
}

export async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export function assertMatchingMediaType(stored: Readonly<{ ref: ArtifactRef }>, metadata: ArtifactPutMetadata): void {
  if (stored.ref.mediaType !== metadata.mediaType) {
    throw new Error(`artifact ${stored.ref.sha256} already exists with media type ${stored.ref.mediaType}`);
  }
}

export const diagnosticStageName = /^([a-f0-9]{64})\.([1-9][0-9]*)\.([a-f0-9-]{36})\.(ordinary|pinned)\.diagnostic\.tmp$/u;
