import { createTrustRunReader } from "../../../../src/backend/runs/trust/canonical-reader.js";
import { createProfileFixtureSet, boundProfileCredentials } from "../../../support/helpers/admission-fixture.js";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDiagnosticCaptureService } from "../../../../src/backend/logs/diagnostics/diagnostic-capture.js";
import { createContentAddressedArtifactWriter } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { createServerVerifiedArtifactReader } from "../../../../src/backend/storage/artifacts/server-verified-artifact-reader.js";
import { ArtifactRefSchema, type ArtifactRef } from "../../../../src/models/artifacts/artifacts.js";
import type { DiagnosticBundle } from "../../../../src/models/trust/diagnostic.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT, HASH_A, HASH_B, NOW } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { RUN_ID, sequentialIdFactory } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { personLookupQueuedRun } from "../../../support/helpers/phase1f-executor-harness.js";
import { AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";

const JSON_BYTES = Uint8Array.from([0x5b, 0x5d]);

interface Fixture {
  readonly root: string;
  readonly artifactRoot: string;
  readonly database: AuthorityDatabase;
  readonly artifacts: ReturnType<typeof createContentAddressedArtifactWriter>;
  readonly artifactReader: ReturnType<typeof createServerVerifiedArtifactReader>;
  readonly sourceReads: number[];
}

export function createDiagnosticBundleFixtures() {
  const profiles = createProfileFixtureSet();
  const disposers: (() => Promise<void>)[] = [];
  return {
    fixture: () => openDiagnosticBundleFixture(profiles, disposers),
    dispose: async () => {
      for (const dispose of disposers.splice(0)) await dispose();
    },
    close: () => profiles.close(),
  };
}

async function openDiagnosticBundleFixture(
  profiles: ReturnType<typeof createProfileFixtureSet>, disposers: (() => Promise<void>)[],
): Promise<Fixture> {
  const profile = await profiles.create();
  const root = profile.stateRoot;
  let database: AuthorityDatabase;
  try {
    database = AuthorityDatabase.open(
      { path: profile.path, busyTimeoutMs: 250, migrationOwner: 'entrypoint' },
      manualClock(new Date(NOW)), undefined, undefined, undefined, boundProfileCredentials(profile.admission),
    );
  } catch (primary) {
    const failures: unknown[] = [primary];
    try { await profile.close(); }
    catch (cleanup) { failures.push(cleanup); }
    if (failures.length > 1) throw new AggregateError(failures, 'diagnostic fixture acquisition failed', { cause: primary });
    throw primary;
  }
  disposers.push(async () => {
    database.close();
    await profile.close();
  });
  const artifacts = createContentAddressedArtifactWriter({ admission: profile.admission });
  const sourceReads: number[] = [];
  const artifactReader = createServerVerifiedArtifactReader({
    admission: profile.admission,
    observeIo(kind, bytes) {
      if (kind === "source-read") sourceReads.push(bytes);
    },
  });
  const readiness = await Promise.allSettled([artifacts.ready, artifactReader.ready]);
  const failures = readiness.flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : []);
  if (failures.length > 0) throw new AggregateError(failures, 'diagnostic fixture readiness failed', { cause: failures[0] });
  database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  database.authority.runs.enqueue(personLookupQueuedRun({ runId: RUN_ID }));
  return { root, artifactRoot: profile.admission.artifactRoot, database, artifacts, artifactReader, sourceReads };
}

export function captureService(value: Fixture, prefix = "d") {
  return createDiagnosticCaptureService({
    authority: value.database.authority,
    artifacts: value.artifacts,
    clock: manualClock(new Date(NOW)),
    ids: sequentialIdFactory(prefix),
  });
}

type CaptureAttachments = Parameters<ReturnType<typeof captureService>["capture"]>[0]["attachments"];

const CONSOLE_ATTACHMENT = {
  kind: "console-summary",
  mediaType: "application/json",
  bytes: JSON_BYTES,
  sensitivity: "redacted",
} as const;

async function captureAttachments(
  value: Fixture,
  attachments: CaptureAttachments,
  { prefix = "d", requestedBy = "local-operator" } = {},
): Promise<DiagnosticBundle> {
  return captureService(value, prefix).capture({
    trigger: "operator-request",
    runId: RUN_ID,
    requestedBy,
    configFingerprint: HASH_A,
    descriptorFingerprint: HASH_B,
    fields: [],
    attachments,
  });
}

export async function captureConsoleBundle(value: Fixture, prefix = "d", requestedBy = "local-operator"): Promise<DiagnosticBundle> {
  return captureAttachments(value, [CONSOLE_ATTACHMENT], { prefix, requestedBy });
}

export async function captureEmptyBundle(value: Fixture): Promise<DiagnosticBundle> {
  return captureAttachments(value, []);
}

export async function captureTwoAttachmentBundle(value: Fixture): Promise<DiagnosticBundle> {
  return captureAttachments(value, [CONSOLE_ATTACHMENT, {
    kind: "accessibility-excerpt",
    mediaType: "text/yaml",
    bytes: new TextEncoder().encode("- button: Retry"),
    sensitivity: "redacted",
  }]);
}

export function bundleDeps(value: Fixture) {
  return {
    runReader: createTrustRunReader(value.database),
    authority: value.database.authority.diagnosticBundles,
    artifactReader: value.artifactReader,
  };
}

export function artifactRefOf(attachment: DiagnosticBundle["attachments"][number]): ArtifactRef {
  return ArtifactRefSchema.parse({
    id: attachment.artifactId,
    sha256: attachment.digest,
    bytes: attachment.byteLength,
    mediaType: attachment.mediaType,
  });
}

export function artifactPath(value: Fixture, ref: ArtifactRef): string {
  return join(value.artifactRoot, `${ref.sha256}.artifact`);
}

type StoredMutation =
  | "valid"
  | "oversized payload"
  | "truncated payload"
  | "content digest"
  | "stored id"
  | "stored digest"
  | "stored size"
  | "stored media type";

export function writeStoredEnvelope(value: Fixture, ref: ArtifactRef, mutation: StoredMutation): void {
  const payloadBase64 = mutation === "oversized payload" ? "W10A"
    : mutation === "truncated payload" ? "Ww=="
      : mutation === "content digest" ? "WF0="
        : "W10=";
  writeFileSync(artifactPath(value, ref), JSON.stringify({
    ref: {
      ...ref,
      ...(mutation === "stored id" ? { id: "00000000-0000-4000-8000-000000000099" } : {}),
      ...(mutation === "stored digest" ? { sha256: "0".repeat(64) } : {}),
      ...(mutation === "stored size" ? { bytes: 3 } : {}),
      ...(mutation === "stored media type" ? { mediaType: "text/plain" } : {}),
    },
    payloadBase64,
  }), "utf8");
}

export function sourceBytesRead(value: Fixture): number {
  return value.sourceReads.reduce((total, bytes) => total + bytes, 0);
}

export function errorTree(error: unknown): readonly unknown[] {
  if (error instanceof AggregateError) {
    return [error, ...error.errors.flatMap((nested) => errorTree(nested))];
  }
  if (error instanceof Error && error.cause !== undefined) {
    return [error, ...errorTree(error.cause)];
  }
  return [error];
}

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
