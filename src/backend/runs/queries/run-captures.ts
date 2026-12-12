import { RunDetailSectionResponseSchema, type RunDetailSectionResponse } from "../../../models/dashboard/run-detail.js";
import { SectionUnavailableError } from "../commands/refusals.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import {
  RunCaptureArtifactWireSchema,
  RunCaptureOriginWireSchema,
  type RunCaptureAvailabilityWire,
  type RunCaptureArtifactWire,
} from "../../../models/dashboard/run-detail.js";
import { DiagnosticBundleSchema, type DiagnosticBundle } from "../../../models/trust/diagnostic.js";
import { ArtifactRefWireSchema, type ArtifactRefWire } from "../../../models/dashboard/artifacts.js";
import { ErrorCodeSchema, RunIdSchema } from "../../../rules/identity/ids.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { DiagnosticBundleBytesMissingError, DiagnosticBundleCorruptError } from "../commands/refusals.js";
import { readDiagnosticBundle } from "./diagnostic-bundle.js";
import { createArtifactVerificationPass } from "./artifact-bytes.js";
import { VerifiedArtifactOperationalError } from "../../storage/artifacts/server-verified-artifact-reader.js";
import type { RunDetailQueryDeps } from "./run-detail-types.js";
import { requireTrustRun } from "../trust/run-reader.js";
import { readStoredCaptureArtifacts, readStoredRunWorkflow } from "./stored-run-read.js";

type RunCaptureQueryDeps = Pick<RunDetailQueryDeps, "runReader" | "captures">;

interface VerifiedRunCaptures {
  readonly state: "available";
  readonly artifacts: readonly RunCaptureArtifactWire[];
}

type RunCaptureInspection = VerifiedRunCaptures | Readonly<{
  state: "absent";
  reason: string;
}>;

type RunCaptureOriginWire = RunCaptureArtifactWire["origins"][number];

interface RunCaptureAccumulator {
  readonly artifact: ArtifactRefWire;
  readonly origins: RunCaptureOriginWire[];
}

function captureCorrupt(runId: string, message: string, cause?: unknown): never {
  throw new DiagnosticBundleCorruptError(
    `run ${runId} diagnostic captures are corrupt: ${message}`,
    ...(cause === undefined ? [] : [{ cause }]),
  );
}

function captureArtifactRef(runId: string, attachment: DiagnosticBundle["attachments"][number]): ArtifactRefWire {
  try {
    return ArtifactRefWireSchema.parse({
      mediaKind: attachment.kind === "screenshot" ? "image" : "data",
      artifactId: attachment.artifactId,
      mediaType: attachment.mediaType,
      byteLength: attachment.byteLength,
      sha256: attachment.digest,
      sensitivity: attachment.sensitivity,
      redaction: attachment.sensitivity === "restricted" ? "restricted-access" : "applied",
      ...(attachment.kind === "screenshot"
        ? { width: attachment.width, height: attachment.height }
        : {}),
    });
  } catch (error: unknown) {
    captureCorrupt(runId, `verified attachment ${attachment.artifactId} cannot form an artifact resource`, error);
  }
}

function checkListedBundle(
  captures: NonNullable<RunCaptureQueryDeps["captures"]>,
  runId: string,
  listed: DiagnosticBundle,
): "retained" | "purged" | "unconfirmed" | "unreadable" {
  let stored: unknown;
  try { stored = captures.authority.get(listed.bundleId); } catch { return "unreadable"; }
  const current = DiagnosticBundleSchema.safeParse(stored);
  if (!current.success || current.data.runId !== runId) return "unconfirmed";
  const { availability, ...retained } = current.data;
  if (canonicalJsonStringify(retained) !== canonicalJsonStringify(listed)) return "unconfirmed";
  return availability?.state === "purged" ? "purged" : "retained";
}

async function withCaptureReadProof<T>(deps: RunCaptureQueryDeps, signal: AbortSignal | undefined, read: () => T): Promise<T> {
  const admittedRead = () => {
    signal?.throwIfAborted();
    return read();
  };
  return deps.captures?.withReadProof === undefined ? admittedRead() : deps.captures.withReadProof(admittedRead);
}

function readCaptureIndex(captures: NonNullable<RunCaptureQueryDeps["captures"]>, runId: string): readonly DiagnosticBundle[] {
  let listed: readonly DiagnosticBundle[];
  try {
    listed = captures.authority.listByRun(runId).map((bundle) => DiagnosticBundleSchema.parse(bundle));
  } catch (error: unknown) {
    captureCorrupt(runId, "the run-indexed bundle set could not be read", error);
  }
  const bundleIds = new Set<string>();
  for (const bundle of listed) {
    if (bundle.runId !== runId) {
      captureCorrupt(runId, "the run index returned a foreign run identity");
    }
    if (bundleIds.has(bundle.bundleId)) {
      captureCorrupt(runId, "the run index returned a duplicate bundle identity");
    }
    bundleIds.add(bundle.bundleId);
  }
  return listed;
}

async function verifyRunCaptures(
  deps: RunCaptureQueryDeps,
  runId: string,
  signal?: AbortSignal,
): Promise<RunCaptureInspection> {
  const { captures } = deps;
  const withReadProof = <T>(read: () => T) => withCaptureReadProof(deps, signal, read);
  await withReadProof(() => requireTrustRun(deps.runReader, runId));
  if (captures === undefined) {
    return { state: "absent", reason: "this composition wires no diagnostic capture authority" };
  }
  const listed = await withReadProof(() => readCaptureIndex(captures, runId));
  const verified: DiagnosticBundle[] = [];
  const verificationPass = createArtifactVerificationPass(captures.artifactReader, signal);
  for (const bundle of listed) {
    if (bundle.availability?.state === "purged") continue;
    let readback: Awaited<ReturnType<typeof readDiagnosticBundle>>;
    try {
      readback = await readDiagnosticBundle({ ...captures, runReader: deps.runReader, withReadProof }, bundle.bundleId, verificationPass, signal);
    } catch (error: unknown) {
      if (signal?.aborted === true && error === signal.reason) throw error;
      await withReadProof(() => requireTrustRun(deps.runReader, runId));
      if (error instanceof VerifiedArtifactOperationalError) throw error;
      if (await withReadProof(() => checkListedBundle(captures, runId, bundle)) === "purged") continue;
      if (error instanceof DiagnosticBundleBytesMissingError) throw error;
      captureCorrupt(runId, `bundle ${bundle.bundleId} failed exact verification`, error);
    }
    if (readback.wire.bundleId !== bundle.bundleId
      || readback.manifest !== canonicalJsonStringify(bundle)) {
      captureCorrupt(runId, `bundle ${bundle.bundleId} exact-id readback disagrees with the run index`);
    }
    verified.push(bundle);
  }
  return retainedArtifacts(captures, runId, verified, withReadProof);
}

async function retainedArtifacts(captures: NonNullable<RunCaptureQueryDeps["captures"]>, runId: string,
  verified: readonly DiagnosticBundle[], withReadProof: <T>(read: () => T) => Promise<T>): Promise<RunCaptureInspection> {
  const artifacts = new Map<string, RunCaptureAccumulator>();
  for (const bundle of verified) {
    const current = await withReadProof(() => checkListedBundle(captures, runId, bundle));
    if (current === "purged") continue;
    if (current !== "retained") captureCorrupt(runId, `bundle ${bundle.bundleId} changed after verification`);
    collectArtifacts(runId, bundle, artifacts);
  }
  if (artifacts.size === 0) {
    return { state: "absent", reason: "this run has no indexed diagnostic capture artifacts" };
  }
  const projected = [...artifacts.values()].map((capture) =>
    deepFreeze(RunCaptureArtifactWireSchema.parse(capture)));
  return { state: "available", artifacts: Object.freeze(projected) };
}

function collectArtifacts(runId: string, bundle: DiagnosticBundle, artifacts: Map<string, RunCaptureAccumulator>) {
  const field = (key: string): unknown => {
    const fields = bundle.redaction.fields.filter(field => field.key === key);
    if (fields.length !== 1 || fields[0]?.transform !== "allow") return undefined;
    return fields[0].value;
  };
  const taskPoint = field("captureStage") === "task-point";
  const anchored = taskPoint ? RunCaptureOriginWireSchema.safeParse({ bundleId: bundle.bundleId, originKind: bundle.origin.kind,
    capturedAt: bundle.createdAt, browserCapture: { nodeId: field("nodeId"), attempt: field("runAttempt"), sessionId: field("browserSessionId"),
      ...(field("captureBoundary") === undefined ? {} : { boundary: field("captureBoundary") }) },
  }) : undefined;
  if (anchored?.success === false) captureCorrupt(runId, "task screenshot capture identity is invalid", anchored.error);
  for (const attachment of bundle.attachments) {
    const candidate = captureArtifactRef(runId, attachment);
    const existing = artifacts.get(candidate.artifactId);
    if (existing !== undefined && canonicalJsonStringify(existing.artifact) !== canonicalJsonStringify(candidate)) {
      captureCorrupt(runId, `artifact ${candidate.artifactId} has conflicting verified metadata`);
    }
    const origin = anchored?.success === true ? anchored.data : { bundleId: bundle.bundleId, originKind: bundle.origin.kind, ...(bundle.operation === undefined ? {} : { operation: bundle.operation, capturedAt: bundle.createdAt }) };
    if (existing === undefined) {
      artifacts.set(candidate.artifactId, { artifact: candidate, origins: [origin] });
    } else {
      existing.origins.push(origin);
    }
  }
}

export async function readRunCaptureAvailability(
  deps: RunCaptureQueryDeps,
  runId: string,
  signal?: AbortSignal,
): Promise<RunCaptureAvailabilityWire> {
  RunIdSchema.parse(runId);
  let inspected: RunCaptureInspection;
  try {
    inspected = await verifyRunCaptures(deps, runId, signal);
  } catch (error: unknown) {
    if (error instanceof DiagnosticBundleCorruptError
      || error instanceof DiagnosticBundleBytesMissingError) {
      return {
        state: "error",
        code: ErrorCodeSchema.parse(error instanceof DiagnosticBundleBytesMissingError
          ? "DIAGNOSTIC_BUNDLE_BYTES_MISSING"
          : "DIAGNOSTIC_BUNDLE_CORRUPT"),
        message: error.message,
        retryable: false,
      };
    }
    throw error;
  }
  await withCaptureReadProof(deps, signal, () => requireTrustRun(deps.runReader, runId));
  const captures: RunCaptureAvailabilityWire = inspected.state === "available"
    ? { state: "available", artifactCount: inspected.artifacts.length }
    : inspected;
  return captures;
}

export async function readRunCaptureSection(deps: RunCaptureQueryDeps & Pick<RunDetailQueryDeps, "canonical" | "descriptors">,
  runId: string, signal?: AbortSignal): Promise<RunDetailSectionResponse> {
  const inspected = await verifyRunCaptures(deps, runId, signal);
  const run = await withCaptureReadProof(deps, signal, () => requireTrustRun(deps.runReader, runId));
  if (inspected.state === "absent") {
    throw new SectionUnavailableError(`section captures is not available for run ${runId}: ${inspected.reason}`);
  }
  return RunDetailSectionResponseSchema.parse({
    section: "captures",
    payload: { runId, artifacts: readStoredCaptureArtifacts(inspected.artifacts, readStoredRunWorkflow(deps, run)) },
  });
}
