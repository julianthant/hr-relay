import { requireTrustRun } from "../trust/run-reader.js";
import type { registeredRunReader } from "./stored-run-read.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { DiagnosticBundleWireSchema, type DiagnosticBundleWire } from "../../../models/dashboard/diagnostic-bundle.js";
import { ArtifactRefSchema, type ArtifactRef } from "../../../models/artifacts/artifacts.js";
import { ArtifactIdSchema, DiagnosticBundleIdSchema } from "../../../rules/identity/ids.js";
import { DiagnosticBundleSchema, type DiagnosticBundle } from "../../../models/trust/diagnostic.js";
import { VerifiedArtifactOperationalError, type ServerVerifiedArtifactReader, type VerifiedByteLease } from "../../storage/artifacts/server-verified-artifact-reader.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { DiagnosticAttachmentStorageRecordSchema } from "../../storage/sqlite/storage-records.js";
import { DiagnosticBundleBytesMissingError, DiagnosticBundleCorruptError, TargetNotFoundError, SectionUnavailableError } from "../commands/refusals.js";
import {
  ArtifactBytesCorruptError,
  createArtifactVerificationPass,
  IndexedArtifactBytesMissingError,
  prepareVerifiedArtifactLease,
  prepareDiagnosticArtifactLease,
  type ArtifactVerificationPass,
} from "./artifact-bytes.js";

import { corrupt, normalizeCorruption, verifyContentIdentity, readExactBundle, checkAttachmentIndex,
  verifyAttachments, checkVerificationResults } from "./diagnostic-verification.js";

export interface DiagnosticBundleQueryDeps {
  readonly runReader?: ReturnType<typeof registeredRunReader>;
  readonly authority: Pick<AuthorityRepositories["diagnosticBundles"], "get" | "listAttachments">;
  readonly artifactReader: ServerVerifiedArtifactReader;
  readonly withReadProof?: <T>(read: () => T) => Promise<T>;
}

function attachmentKey(kind: DiagnosticBundle["attachments"][number]["kind"]): string {
  switch (kind) {
    case "screenshot": return "Screenshot";
    case "accessibility-excerpt": return "Accessibility excerpt";
    case "network-summary": return "Network summary";
    case "console-summary": return "Console summary";
  }
}

function attachmentDetail(attachment: DiagnosticBundle["attachments"][number]): string {
  const bytes = `${String(attachment.byteLength)} byte${attachment.byteLength === 1 ? "" : "s"}`;
  const dimensions = attachment.kind === "screenshot" ? ` · ${String(attachment.width)} × ${String(attachment.height)} px` : "";
  return `${attachment.mediaType} · ${bytes}${dimensions} · ${attachment.sensitivity}`;
}

export interface DiagnosticBundleReadback {
  readonly wire: DiagnosticBundleWire;
  readonly manifest: string;
}

export interface DiagnosticBundleAttachmentReadback {
  readonly ref: ArtifactRef;
  readonly lease: VerifiedByteLease;
}

export async function readDiagnosticBundle(deps: DiagnosticBundleQueryDeps, bundleIdInput: unknown,
  verificationPass?: ArtifactVerificationPass, signal?: AbortSignal): Promise<DiagnosticBundleReadback> {
  const pass = verificationPass ?? createArtifactVerificationPass(deps.artifactReader, signal);
  const bundleId = DiagnosticBundleIdSchema.parse(bundleIdInput);
  const { withReadProof } = deps;
  const read = () => readExactBundle(deps, bundleId, signal);
  const bundle = withReadProof === undefined ? read() : await withReadProof(read);
  const checkRun = () => requireTrustRun(deps.runReader, bundle.runId);
  if (withReadProof === undefined) checkRun();
  else await withReadProof(checkRun);
  verifyContentIdentity(bundle);
  const checkIndex = () => checkAttachmentIndex(deps, bundle);
  if (withReadProof === undefined) checkIndex();
  else await withReadProof(checkIndex);
  const results = await verifyAttachments(bundle, deps, pass);
  checkVerificationResults(bundleId, results, pass);
  if (withReadProof === undefined) checkRun();
  else await withReadProof(checkRun);
  const readCurrent = () => deps.authority.get(bundleId);
  const current = withReadProof === undefined ? readCurrent() : await withReadProof(readCurrent);
  if (current === undefined) throw new TargetNotFoundError(`diagnostic bundle ${bundleId} was removed during verification`);
  const { availability: marker, ...retained } = current;
  if (marker?.state === "purged" && canonicalJsonStringify(retained) === canonicalJsonStringify(bundle)) {
    throw new SectionUnavailableError(`Diagnostic capture bytes were purged by retention at ${marker.at}.`);
  }
  if (canonicalJsonStringify(current) !== canonicalJsonStringify(bundle)) corrupt(bundleId, "authority changed during verification");
  return bundleReadback(bundle);
}

function bundleReadback(bundle: DiagnosticBundle): DiagnosticBundleReadback {
  const bundleId = bundle.bundleId;
  let byteSize = 0;
  for (const attachment of bundle.attachments) {
    byteSize += attachment.byteLength;
    if (!Number.isSafeInteger(byteSize)) corrupt(bundleId, "attachment byte size exceeds safe accounting");
  }
  try {
    return Object.freeze({
      wire: DiagnosticBundleWireSchema.parse({
        bundleId: bundle.bundleId,
        capturedAt: bundle.createdAt,
        byteSize,
        contentDigest: bundle.contentDigest,
        redaction: bundle.redaction,
        contents: bundle.attachments.map((attachment) => ({
          kind: attachment.kind,
          key: attachmentKey(attachment.kind),
          detail: attachmentDetail(attachment),
          artifactId: attachment.artifactId,
          mediaType: attachment.mediaType,
          byteLength: attachment.byteLength,
          digest: attachment.digest,
          sensitivity: attachment.sensitivity,
          ...(attachment.kind === "screenshot" ? { width: attachment.width, height: attachment.height } : {}),
        })),
      }),
      manifest: canonicalJsonStringify(bundle),
    });
  } catch (error: unknown) {
    normalizeCorruption(bundleId, "the served readback could not be constructed", error);
  }
}

function attachmentRef(bundleId: string, artifactId: string, content: DiagnosticBundleWire["contents"][number]) {
  try {
    return ArtifactRefSchema.parse({
      id: content.artifactId,
      sha256: content.digest,
      bytes: content.byteLength,
      mediaType: content.mediaType,
    });
  } catch (error: unknown) {
    normalizeCorruption(bundleId, `attachment ${artifactId} could not be bound to its exact bundle index`, error);
  }
}

export async function readDiagnosticBundleAttachment(
  deps: DiagnosticBundleQueryDeps,
  bundleIdInput: unknown,
  artifactIdInput: unknown,
  signal?: AbortSignal,
): Promise<DiagnosticBundleAttachmentReadback> {
  const bundleId = DiagnosticBundleIdSchema.parse(bundleIdInput);
  const artifactId = ArtifactIdSchema.parse(artifactIdInput);
  const bundle = await readDiagnosticBundle(deps, bundleId, undefined, signal);
  const content = bundle.wire.contents.find((candidate) => candidate.artifactId === artifactId);
  if (content === undefined) {
    throw new TargetNotFoundError(`diagnostic bundle ${bundleId} does not index attachment ${artifactId}`);
  }
  const ref = attachmentRef(bundleId, artifactId, content);
  try {
    const lease = await prepareVerifiedArtifactLease(deps.artifactReader, ref, signal);
    return await admitAttachment(deps, { bundleId, bundle }, ref, lease);
  } catch (error: unknown) {
    if (signal?.aborted === true && error === signal.reason) throw error;
    if (error instanceof VerifiedArtifactOperationalError) throw error;
    if (error instanceof TargetNotFoundError || error instanceof SectionUnavailableError) throw error;
    if (error instanceof IndexedArtifactBytesMissingError) {
      throw new DiagnosticBundleBytesMissingError(
        `diagnostic bundle ${bundleId}: attachment ${artifactId} (${content.kind}) has no stored bytes`, { cause: error },
      );
    }
    if (error instanceof ArtifactBytesCorruptError) {
      corrupt(bundleId, `attachment ${artifactId} ${error.detail}`, error);
    }
    normalizeCorruption(bundleId, `attachment ${artifactId} could not be prepared`, error);
  }
}

async function admitAttachment(deps: DiagnosticBundleQueryDeps, { bundleId, bundle }: { bundleId: string; bundle: DiagnosticBundleReadback },
  ref: ArtifactRef, lease: VerifiedByteLease) {
  try {
    const manifest = DiagnosticBundleSchema.parse(JSON.parse(bundle.manifest));
    requireTrustRun(deps.runReader, manifest.runId);
    const current = deps.authority.get(bundleId);
    if (current === undefined) throw new TargetNotFoundError(`diagnostic bundle ${bundleId} was removed during attachment preparation`);
    if (canonicalJsonStringify(current) !== bundle.manifest) corrupt(bundleId, "authority changed during attachment preparation");
    return Object.freeze({ ref, lease });
  } catch (error) {
    const failures: unknown[] = [error];
    try { await lease.dispose(); } catch (cleanup) { failures.push(cleanup); }
    if (failures.length > 1) {
      throw new AggregateError(failures, "diagnostic attachment admission and lease cleanup failed", { cause: error });
    }
    throw error;
  }
}

type LiveDeps = DiagnosticBundleQueryDeps & Readonly<{
  authority: DiagnosticBundleQueryDeps["authority"] & Pick<AuthorityRepositories["diagnosticBundles"], "findByArtifact">;
}>;

type ArtifactId = ReturnType<typeof ArtifactIdSchema.parse>;

function verifiedMember(deps: LiveDeps, artifactId: ArtifactId, input: unknown) {
  const member = DiagnosticAttachmentStorageRecordSchema.parse(input);
  const bundle = deps.authority.get(member.bundleId);
  if (bundle === undefined) corrupt(member.bundleId, "artifact membership names a missing bundle");
  const parsed = DiagnosticBundleSchema.parse(bundle);
  verifyContentIdentity(parsed);
  if (parsed.bundleId !== member.bundleId) corrupt(member.bundleId, "artifact membership names a foreign bundle");
  const attachment = parsed.attachments.find(candidate => candidate.artifactId === artifactId);
  if (attachment === undefined || canonicalJsonStringify(attachment) !== canonicalJsonStringify(member.attachment)
    || member.createdAt !== parsed.createdAt) corrupt(member.bundleId, "artifact membership disagrees with its bundle");
  return { member, parsed, attachment };
}

function runMembership(reader: NonNullable<LiveDeps["runReader"]>, parsed: DiagnosticBundle, artifactId: ArtifactId) {
  const existence = reader.read(parsed.runId);
  if (existence.state === "absent" && existence.workflowUnavailable === true) {
    if (existence.runId !== parsed.runId) throw new Error(`TRUST_RUN_IDENTITY_MISMATCH: ${parsed.runId}`);
    return "retired";
  }
  if (existence.state !== "present") {
    throw new TargetNotFoundError(`diagnostic artifact ${artifactId} links to ${existence.state} run ${parsed.runId}`);
  }
  if (existence.run.envelope.runId !== parsed.runId) throw new Error(`TRUST_RUN_IDENTITY_MISMATCH: ${parsed.runId}`);
  return existence.disposition;
}

function inspectMemberships(deps: LiveDeps, artifactId: ArtifactId) {
  if (deps.runReader === undefined) throw new Error("TRUST_RUN_READER_NOT_CONFIGURED");
  const indexed = deps.authority.findByArtifact(artifactId);
  const live: typeof indexed[number][] = [];
  let sharedRef: ArtifactRef | undefined;
  let purgedAt: string | undefined, purgedCount = 0;
  let hasRetiredMember = false;
  for (const input of indexed) {
    const { member, parsed, attachment } = verifiedMember(deps, artifactId, input);
    if (parsed.availability?.state === "purged") { purgedAt = parsed.availability.at; purgedCount += 1; continue; }
    const ref = ArtifactRefSchema.parse({ id: attachment.artifactId, sha256: attachment.digest,
      bytes: attachment.byteLength, mediaType: attachment.mediaType });
    if (sharedRef !== undefined && canonicalJsonStringify(sharedRef) !== canonicalJsonStringify(ref)) {
      corrupt(member.bundleId, "shared artifact metadata disagrees across live/archive memberships");
    }
    sharedRef = ref;
    const disposition = runMembership(deps.runReader, parsed, artifactId);
    if (disposition === "retired") hasRetiredMember = true;
    if (disposition === "live") live.push(member);
  }
  if (purgedAt !== undefined && purgedCount === indexed.length) {
    throw new SectionUnavailableError(`Diagnostic capture bytes were purged by retention at ${purgedAt}.`);
  }
  if (hasRetiredMember && live.length === 0) throw new TargetNotFoundError(`diagnostic artifact ${artifactId} has no registered live run membership`);
  if (indexed.length > 0 && live.length === 0) {
    throw new SectionUnavailableError(`diagnostic artifact ${artifactId} belongs only to archived runs; use its immutable Archive resource`);
  }
  return live;
}

export async function prepareLiveDiagnosticArtifactLease(
  deps: LiveDeps,
  artifactIdInput: unknown,
  signal?: AbortSignal,
): Promise<DiagnosticBundleAttachmentReadback> {
  const artifactId = ArtifactIdSchema.parse(artifactIdInput);
  const liveMemberships = () => {
    try { return inspectMemberships(deps, artifactId); } catch (error) {
      if (signal?.aborted === true && error === signal.reason) throw error;
      if (error instanceof TargetNotFoundError || error instanceof SectionUnavailableError) throw error;
      normalizeCorruption(artifactId, "attachment authority could not be verified", error);
    }
  };
  const initial = liveMemberships();
  const lease = await prepareDiagnosticArtifactLease({ authority: { findByArtifact: () => initial },
    artifactReader: deps.artifactReader }, artifactId, signal);
  try {
    const current = liveMemberships();
    if (current.length === 0) throw new TargetNotFoundError(`diagnostic artifact ${artifactId} membership was removed during preparation`);
    for (const { attachment } of current) {
      if (attachment.artifactId !== lease.ref.id || attachment.digest !== lease.ref.sha256
        || attachment.byteLength !== lease.ref.bytes || attachment.mediaType !== lease.ref.mediaType) {
        throw new DiagnosticBundleCorruptError(`diagnostic artifact ${artifactId} membership changed during preparation`);
      }
    }
    return lease;
  } catch (error) {
    const failures: unknown[] = [error];
    try { await lease.lease.dispose(); } catch (cleanup) { failures.push(cleanup); }
    if (failures.length > 1) throw new AggregateError(failures, "generic artifact admission and lease cleanup failed", { cause: error });
    throw error;
  }
}
