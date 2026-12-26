
import { z } from "zod";
import type { DiagnosticArtifactWriter, StagedDiagnosticArtifact } from "../../../workflow-kit/artifacts.js";
import type { Clock } from "../../../rules/time/clock.js";
import type { IdFactory } from "../../../rules/identity/identifiers.js";
import { DiagnosticBundleIdSchema, FingerprintSchema, IsoInstantSchema, RunIdSchema } from "../../../rules/identity/ids.js";
import { redactDiagnosticFields } from "../../../rules/redaction/redaction.js";
import {
  assertDiagnosticExportSafe,
  deriveDiagnosticContentDigest,
  diagnosticOriginOfTrigger,
  planDiagnosticRetention,
  type DiagnosticCaptureTrigger,
} from "../../../models/trust/diagnostic-capture.js";
import {
  DiagnosticAttachmentSchema,
  DiagnosticBundleSchema,
  type DiagnosticBundle,
} from "../../../models/trust/diagnostic.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";


const ATTACHMENT_MEDIA_TYPES = Object.freeze({
  screenshot: ["image/png", "image/jpeg"],
  "accessibility-excerpt": ["text/yaml"],
  "network-summary": ["application/json"],
  "console-summary": ["application/json"],
} as const);

export type DiagnosticAttachmentKind = keyof typeof ATTACHMENT_MEDIA_TYPES;

export interface DiagnosticAttachmentSource {
  readonly kind: DiagnosticAttachmentKind;
  readonly mediaType: string;
  readonly bytes: Uint8Array;
  readonly sensitivity: "redacted" | "restricted";
  readonly width?: number;
  readonly height?: number;
}

export interface DiagnosticCaptureRequest {
  readonly trigger: DiagnosticCaptureTrigger;
  readonly runId: string;
  readonly failureId?: string;
  readonly requestedBy?: string;
  readonly configFingerprint: string;
  readonly descriptorFingerprint: string;
  readonly fields: unknown;
  readonly attachments: readonly DiagnosticAttachmentSource[];

  readonly retention?: unknown;
}

export interface DiagnosticCaptureService {
  prepare(request: DiagnosticCaptureRequest): Promise<DiagnosticBundle>;
  persist(bundle: unknown): DiagnosticBundle;
  discard(bundle: DiagnosticBundle): void;
  capture(request: DiagnosticCaptureRequest): Promise<DiagnosticBundle>;
}

export interface DiagnosticCaptureDependencies {
  readonly artifacts: DiagnosticArtifactWriter;
  readonly authority: Pick<AuthorityRepositories, "diagnosticBundles">;
  readonly clock: Clock;
  readonly ids: IdFactory;

  readonly retentionDays?: number;
}

function assertAttachmentShape(source: DiagnosticAttachmentSource): void {
  const allowed: readonly string[] = ATTACHMENT_MEDIA_TYPES[source.kind];
  if (!allowed.includes(source.mediaType)) {
    throw new Error(`diagnostic attachment ${source.kind} cannot carry media type ${source.mediaType}`);
  }
  if (source.sensitivity === "restricted" && source.kind !== "screenshot") {
    throw new Error(`diagnostic attachment ${source.kind} must be redacted before capture; only a screenshot may stay restricted`);
  }
  if (source.kind === "screenshot") {
    if (source.width === undefined || source.height === undefined) {
      throw new Error("a diagnostic screenshot must record its captured width and height");
    }
  } else if (source.width !== undefined || source.height !== undefined) {
    throw new Error(`diagnostic attachment ${source.kind} has no pixel dimensions`);
  }
  if (source.bytes.byteLength === 0) {
    throw new Error(`diagnostic attachment ${source.kind} carries no bytes`);
  }
}

type Preparation = { bundle: DiagnosticBundle; stages: StagedDiagnosticArtifact[]; settled?: DiagnosticBundle };
type Preparations = WeakMap<object, Preparation>;

const dispose = (stages: readonly StagedDiagnosticArtifact[], unpublishedOnly: boolean) => {
  const failures: unknown[] = [];
  for (const stage of stages) {
    try {
      if (unpublishedOnly && stage.published) stage.release();
      else stage.dispose();
    } catch (error) { failures.push(error); }
  }
  if (failures.length > 0) throw new AggregateError(failures, "diagnostic-stage-disposal-failed");
};

function settleCommitted(dependencies: DiagnosticCaptureDependencies, owner: Preparation) {
  try {
    const stored = dependencies.authority.diagnosticBundles.get(owner.bundle.bundleId);
    if (stored === undefined) throw new Error("diagnostic-commit-owner-missing");
    owner.settled = stored;
  } catch (error) {
    const failures = [error];
    try {
      dispose(owner.stages, false);
    } catch (cleanup) {
      failures.push(cleanup);
    }
    if (failures.length === 1) throw error;
    throw new AggregateError(failures, "diagnostic-capture-settlement-failed", { cause: error });
  }
  dispose(owner.stages, false);
}

function persistBundle(dependencies: DiagnosticCaptureDependencies, prepared: Preparations, bundleInput: unknown): DiagnosticBundle {
  const bundle = DiagnosticBundleSchema.parse(bundleInput);
  const owner = typeof bundleInput === "object" && bundleInput !== null ? prepared.get(bundleInput) : undefined;
  if (owner === undefined) {
    const saved = dependencies.authority.diagnosticBundles.get(bundle.bundleId);
    if (saved !== undefined && JSON.stringify(saved) === JSON.stringify(bundle)) return dependencies.authority.diagnosticBundles.insert(bundle).record;
    if (bundle.attachments.length > 0) throw new Error("diagnostic-preparation-not-owned");
    return dependencies.authority.diagnosticBundles.insert(bundle).record;
  }
  if (JSON.stringify(owner.bundle) !== JSON.stringify(bundle)) throw new Error("diagnostic-preparation-owner-mismatch");
  if (owner.settled !== undefined) {
    const stored = dependencies.authority.diagnosticBundles.get(bundle.bundleId);
    if (JSON.stringify(stored) !== JSON.stringify(owner.settled)) throw new Error("diagnostic-settlement-replay-mismatch");
    dispose(owner.stages, false);
    return owner.settled;
  }
  try {
    return dependencies.authority.diagnosticBundles.insertPrepared(bundle, {
      publish: () => {
        const attachments = bundle.attachments.map((attachment, index) => {
          const stage = owner.stages[index];
          if (stage === undefined) throw new Error("diagnostic-stage-membership-mismatch");
          const ref = stage.publish();
          return DiagnosticAttachmentSchema.parse({ ...attachment, artifactId: ref.id });
        });
        return DiagnosticBundleSchema.parse({ ...bundle, attachments,
          contentDigest: deriveDiagnosticContentDigest({ runId: bundle.runId, origin: bundle.origin,
            capturedAt: bundle.createdAt, configFingerprint: bundle.configFingerprint,
            descriptorFingerprint: bundle.descriptorFingerprint, redaction: bundle.redaction, attachments,
            ...(bundle.operation === undefined ? {} : { operation: bundle.operation }) }) });
      },
      committed: () => settleCommitted(dependencies, owner),
    }).record;
  } catch (error) {
    try { dispose(owner.stages, true); } catch (cleanup) { throw new AggregateError([error, cleanup], "diagnostic-capture-settlement-failed", { cause: cleanup }); }
    throw error;
  }
}

function assertBundleSize(request: DiagnosticCaptureRequest) {
  let bundleBytes = 0;
  for (const source of request.attachments) {
    assertAttachmentShape(source);
    if (source.bytes.byteLength > (source.kind === "screenshot" ? 10 : 1) * 1024 * 1024) throw new Error("diagnostic-attachment-size-exceeded");
    bundleBytes += source.bytes.byteLength;
  }
  if (bundleBytes > 50 * 1024 * 1024) throw new Error("diagnostic-bundle-size-exceeded");
}

function stagedAttachment(source: DiagnosticAttachmentSource, stage: StagedDiagnosticArtifact) {
  const ref = stage.ref;
  return DiagnosticAttachmentSchema.parse({
    kind: source.kind,
    artifactId: ref.id,
    mediaType: source.mediaType,
    byteLength: ref.bytes,
    digest: ref.sha256,
    sensitivity: source.sensitivity,
    ...(source.kind === "screenshot" ? { width: source.width, height: source.height } : {}),
  });
}

async function prepareBundle(dependencies: DiagnosticCaptureDependencies, prepared: Preparations, request: DiagnosticCaptureRequest): Promise<DiagnosticBundle> {
  const origin = diagnosticOriginOfTrigger({
    trigger: request.trigger,
    ...(request.failureId === undefined ? {} : { failureId: request.failureId }),
    ...(request.requestedBy === undefined ? {} : { requestedBy: request.requestedBy }),
  });
  const capturedAt = IsoInstantSchema.parse(dependencies.clock.now().toISOString());
  const redaction = assertDiagnosticExportSafe(redactDiagnosticFields(request.fields));

  assertBundleSize(request);
  const stages: StagedDiagnosticArtifact[] = [];
  const retention = planDiagnosticRetention({ capturedAt, request: request.retention ?? { kind: "ordinary" },
    ...(dependencies.retentionDays === undefined ? {} : { retentionDays: dependencies.retentionDays }) });
  const attachments: z.infer<typeof DiagnosticAttachmentSchema>[] = [];
  try {
    for (const source of request.attachments) {
      assertAttachmentShape(source);
      const stage = await dependencies.artifacts.stageDiagnostic(source.bytes, { mediaType: source.mediaType }, retention.kind);
      stages.push(stage);
      attachments.push(stagedAttachment(source, stage));
    }

    const bundle = DiagnosticBundleSchema.parse({
      bundleId: DiagnosticBundleIdSchema.parse(dependencies.ids.uuid()),
      runId: RunIdSchema.parse(request.runId),
      origin,
      createdAt: capturedAt,
      contentDigest: deriveDiagnosticContentDigest({
        runId: request.runId,
        origin,
        capturedAt,
        configFingerprint: request.configFingerprint,
        descriptorFingerprint: request.descriptorFingerprint,
        redaction,
        attachments,
      }),
      configFingerprint: FingerprintSchema.parse(request.configFingerprint),
      descriptorFingerprint: FingerprintSchema.parse(request.descriptorFingerprint),
      redaction,
      attachments,
      retention,
    });
    prepared.set(bundle, { bundle: DiagnosticBundleSchema.parse(bundle), stages });
    return bundle;
  } catch (error) {
    try { dispose(stages, true); } catch (cleanup) { throw new AggregateError([error, cleanup], "diagnostic-preparation-failed", { cause: cleanup }); }
    throw error;
  }
}

export function createDiagnosticCaptureService(
  dependencies: DiagnosticCaptureDependencies,
): DiagnosticCaptureService {
  const prepared: Preparations = new WeakMap();
  const prepare = (request: DiagnosticCaptureRequest) => prepareBundle(dependencies, prepared, request);
  const persist = (bundle: unknown) => persistBundle(dependencies, prepared, bundle);
  const discard = (bundle: DiagnosticBundle) => {
    const owner = prepared.get(bundle);
    if (owner === undefined || JSON.stringify(owner.bundle) !== JSON.stringify(bundle)) throw new Error("diagnostic-preparation-owner-mismatch");
    dispose(owner.stages, true);
  };
  return Object.freeze({
    prepare,
    persist,
    discard,
    capture: async (request: DiagnosticCaptureRequest) => persist(await prepare(request)),
  });
}
