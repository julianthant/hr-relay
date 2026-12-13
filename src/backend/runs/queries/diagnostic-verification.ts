import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { ArtifactRefSchema } from "../../../models/artifacts/artifacts.js";
import { deriveDiagnosticContentDigest } from "../../../models/trust/diagnostic-capture.js";
import { DiagnosticBundleSchema, type DiagnosticBundle } from "../../../models/trust/diagnostic.js";
import { VerifiedArtifactOperationalError, type ServerVerifiedArtifactReader } from "../../storage/artifacts/server-verified-artifact-reader.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { DiagnosticAttachmentStorageRecordSchema } from "../../storage/sqlite/storage-records.js";
import { DiagnosticBundleBytesMissingError, DiagnosticBundleCorruptError, TargetNotFoundError, SectionUnavailableError } from "../commands/refusals.js";
import {
  ArtifactBytesCorruptError,
  IndexedArtifactBytesMissingError,
  verifyArtifactBytes,
  type ArtifactVerificationPass,
} from "./artifact-bytes.js";
import type { DiagnosticBundleQueryDeps } from "./diagnostic-bundle.js";

export function corrupt(bundleId: string, message: string, cause?: unknown): never {
  throw new DiagnosticBundleCorruptError(
    `diagnostic bundle ${bundleId} is corrupt: ${message}`,
    ...(cause === undefined ? [] : [{ cause }]),
  );
}

export function normalizeCorruption(bundleId: string, message: string, error: unknown): never {
  if (error instanceof DiagnosticBundleCorruptError) throw error;
  throw new DiagnosticBundleCorruptError(
    `diagnostic bundle ${bundleId} is corrupt: ${message}`,
    { cause: error },
  );
}

export function verifyContentIdentity(bundle: DiagnosticBundle): void {
  const bundleId = bundle.bundleId;
  let expectedDigest: string;
  try {
    expectedDigest = deriveDiagnosticContentDigest({
      runId: bundle.runId,
      origin: bundle.origin,
      capturedAt: bundle.createdAt,
      configFingerprint: bundle.configFingerprint,
      descriptorFingerprint: bundle.descriptorFingerprint,
      redaction: bundle.redaction,
      attachments: bundle.attachments,
      ...(bundle.operation === undefined ? {} : { operation: bundle.operation }),
    });
  } catch (error: unknown) {
    normalizeCorruption(bundleId, "the content identity could not be verified", error);
  }
  if (bundle.contentDigest !== expectedDigest) {
    corrupt(bundleId, "the content identity does not match the durable record");
  }
}

function throwOwnedFailure(error: unknown, message: string): never {
  if (error instanceof Error) throw error;
  throw new Error(message, { cause: error });
}

async function verifyArtifact(
  bundleId: string,
  attachment: DiagnosticBundle["attachments"][number],
  artifactReader: ServerVerifiedArtifactReader,
  pass: ArtifactVerificationPass,
): Promise<void> {
  const attachmentLabel = `attachment ${attachment.artifactId} (${attachment.kind})`;
  try {
    const ref = ArtifactRefSchema.parse({
      id: attachment.artifactId,
      sha256: attachment.digest,
      bytes: attachment.byteLength,
      mediaType: attachment.mediaType,
    });
    await verifyArtifactBytes(artifactReader, ref, pass);
  } catch (error: unknown) {
    if (pass.isAbort(error)) throw error;
    if (error instanceof VerifiedArtifactOperationalError) throw error;
    if (error instanceof TargetNotFoundError || error instanceof SectionUnavailableError) throw error;
    if (error instanceof IndexedArtifactBytesMissingError) {
      throw new DiagnosticBundleBytesMissingError(
        `diagnostic bundle ${bundleId}: ${attachmentLabel} has no stored bytes`, { cause: error },
      );
    }
    if (error instanceof ArtifactBytesCorruptError) {
      corrupt(bundleId, `${attachmentLabel} ${error.detail}`, error);
    }
    normalizeCorruption(bundleId, `${attachmentLabel} could not be verified`, error);
  }
}

function verifyAttachmentIndex(
  bundle: DiagnosticBundle,
  indexed: ReturnType<AuthorityRepositories["diagnosticBundles"]["listAttachments"]>,
): void {
  if (indexed.length !== bundle.attachments.length) {
    corrupt(bundle.bundleId, `attachment index has ${String(indexed.length)} rows but bundle names ${String(bundle.attachments.length)}`);
  }
  const byArtifactId = new Map(indexed.map((row) => {
    const parsed = DiagnosticAttachmentStorageRecordSchema.parse(row);
    return [parsed.attachment.artifactId, parsed] as const;
  }));
  if (byArtifactId.size !== indexed.length) corrupt(bundle.bundleId, "attachment index repeats an artifact id");
  for (const attachment of bundle.attachments) {
    const indexedRecord = byArtifactId.get(attachment.artifactId);
    if (indexedRecord === undefined) corrupt(bundle.bundleId, `attachment index lacks ${attachment.artifactId}`);
    const expectedRecord = DiagnosticAttachmentStorageRecordSchema.parse({
      bundleId: bundle.bundleId,
      attachment,
      createdAt: bundle.createdAt,
    });
    if (canonicalJsonStringify(indexedRecord) !== canonicalJsonStringify(expectedRecord)) {
      corrupt(bundle.bundleId, `attachment index disagrees with ${attachment.artifactId}`);
    }
  }
}

export function readExactBundle(deps: DiagnosticBundleQueryDeps, bundleId: string, signal: AbortSignal | undefined): DiagnosticBundle {
  let stored: DiagnosticBundle | undefined;
  try {
    stored = deps.authority.get(bundleId);
  } catch (error: unknown) {
    if (signal?.aborted === true && error === signal.reason) throw error;
    normalizeCorruption(bundleId, "the durable authority record could not be read", error);
  }
  if (stored === undefined) throw new TargetNotFoundError(`diagnostic bundle ${bundleId} does not exist`);
  if (stored.availability?.state === "purged") throw new SectionUnavailableError(`Diagnostic capture bytes were purged by retention at ${stored.availability.at}.`);
  let bundle: DiagnosticBundle;
  try {
    bundle = DiagnosticBundleSchema.parse(stored);
  } catch (error: unknown) {
    normalizeCorruption(bundleId, "the durable authority record is invalid", error);
  }
  if (bundle.bundleId !== bundleId) {
    corrupt(bundleId, "durable authority identity mismatch");
  }
  return bundle;
}

export function checkAttachmentIndex(deps: DiagnosticBundleQueryDeps, bundle: DiagnosticBundle): void {
  try {
    verifyAttachmentIndex(bundle, deps.authority.listAttachments(bundle.bundleId));
  } catch (error: unknown) {
    normalizeCorruption(bundle.bundleId, "the attachment index could not be verified", error);
  }
}

export function verifyAttachments(bundle: DiagnosticBundle, deps: DiagnosticBundleQueryDeps, pass: ArtifactVerificationPass) {
  const bundleId = bundle.bundleId;
  return Promise.all(bundle.attachments.map(async (attachment): Promise<
    Readonly<{ state: "verified" }> | Readonly<{ state: "failed"; error: unknown }>
  > => {
    try {
      await verifyArtifact(bundleId, attachment, deps.artifactReader, pass);
      return { state: "verified" };
    } catch (error: unknown) {
      return { state: "failed", error };
    }
  }));
}

export function checkVerificationResults(bundleId: string, verificationResults: Awaited<ReturnType<typeof verifyAttachments>>, pass: ArtifactVerificationPass) {
  const failures = verificationResults.flatMap((result) => result.state === "failed" ? [result.error] : []);
  if (failures.length === 1) {
    throwOwnedFailure(failures[0], "diagnostic bundle attachment verification failed with a non-Error reason");
  }
  if (failures.length > 1) {
    const primary = failures[0];
    const aggregate = new AggregateError(
      failures,
      "diagnostic bundle attachment verification failures",
      { cause: primary },
    );
    const aborted = failures.find((failure) => pass.isAbort(failure));
    if (aborted !== undefined) {
      throwOwnedFailure(aborted, "diagnostic bundle attachment verification aborted with a non-Error reason");
    }
    if (failures.some((failure) => failure instanceof VerifiedArtifactOperationalError)) {
      throw new VerifiedArtifactOperationalError({ cause: aggregate });
    }
    if (failures.some((failure) => failure instanceof DiagnosticBundleBytesMissingError)) {
      throw new DiagnosticBundleBytesMissingError(
        `diagnostic bundle ${bundleId}: attachment verification found missing bytes among multiple failures`,
        { cause: aggregate },
      );
    }
    throw new DiagnosticBundleCorruptError(
      `diagnostic bundle ${bundleId} is corrupt: multiple attachments failed verification`,
      { cause: aggregate },
    );
  }
}
