import assert from "node:assert/strict";
import { Hono } from "hono";
import { afterEach, it } from "vitest";
import { createOperatorRunDetail } from "../../../../../src/backend/app/composition/dashboard/run-detail.js";
import type { AuthorityDatabase } from "../../../../../src/backend/storage/sqlite/authority-database.js";
import type { DashboardApp } from "../../../../../src/backend/transports/http/routes/api-types.js";
import { registerTrustRoutes } from "../../../../../src/backend/transports/http/routes/trust.js";
import { ArtifactOutboxStorageRecordSchema, type GeneratedArtifact } from "../../../../../src/models/artifacts/generated-artifact.js";
import { RunDetailSectionResponseSchema, type LogRowWire } from "../../../../../src/models/dashboard/run-detail.js";
import { redactObservedEvidenceLeaf } from "../../../../../src/models/trust/evidence-classification.js";
import { deriveSchemaHash } from "../../../../../src/models/validation/schema-bound-value.js";
import { deriveArtifactProjectionRows } from "../../../../../src/models/workflow/artifact-projection.js";
import { ReadCrmWorksheetArchives } from "../../../../../src/models/workflows/crm-doc-download/read-worksheet-archives.js";
import { sha256Hex } from "../../../../../src/rules/validation/sha256.js";
import { uuidOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { createRunQueueProjectionTestWorld } from "../../../../support/helpers/backend/run-queue-projection-world.js";
import { crmDocDownloadModule } from "../../../../support/helpers/registered-workflows.js";

const { world, queuedEventOf, cleanup, otherConnection } = createRunQueueProjectionTestWorld();
afterEach(cleanup);

const { descriptor } = crmDocDownloadModule;
const nodeId = "worksheet-archives";
const taskId = ReadCrmWorksheetArchives.id;
const example = ReadCrmWorksheetArchives.example.collection;
const relativePath = "July 6/July 6.zip";
const otherPath = "July 7/July 7.zip";
const files = example.files.map(file => ({ ...file, relativePath }));
const archiveCases = [
  "historical", "pending", "foreign", "proved", "cancelled",
  "wrong prefix", "wrong digest", "wrong byte count", "wrong media", "old attempt", "unrelated origin",
] as const;
type ArchiveCase = typeof archiveCases[number];

function manifestRef(path: string, id: string) {
  const manifest = JSON.stringify({ files: files.map(({ artifact }) => ({
    artifact: { bytes: artifact.bytes, id: artifact.id, mediaType: artifact.mediaType, sha256: artifact.sha256 },
    relativePath: path,
  })) });
  return { ...example.artifact, id, sha256: sha256Hex(manifest), bytes: Buffer.byteLength(manifest) };
}

const originalRef = manifestRef(relativePath, example.artifact.id);

function publicationRef(sourceRunId: string, state: ArchiveCase) {
  const id = uuidOf(366);
  const destination = manifestRef(`${sourceRunId}/${relativePath}`, id);
  assert.notEqual(destination.sha256, originalRef.sha256);
  assert.equal(destination.bytes - originalRef.bytes, Buffer.byteLength(`${sourceRunId}/`) * files.length);
  switch (state) {
    case "historical": return originalRef;
    case "wrong prefix": return manifestRef(`${uuidOf(367)}/${relativePath}`, id);
    case "wrong digest": return { ...destination, sha256: originalRef.sha256 };
    case "wrong byte count": return { ...destination, bytes: destination.bytes + 1 };
    case "wrong media": return { ...destination, mediaType: "application/json" };
    default: return destination;
  }
}

function seedPublication(database: AuthorityDatabase, sourceRunId: string, at: string, state: ArchiveCase) {
  const [projection] = deriveArtifactProjectionRows({ specs: descriptor.artifactProjections ?? [], nodeId,
    outputValue: { collection: { files, artifact: originalRef } }, runId: sourceRunId });
  assert.ok(projection);
  const { value, ...identity } = projection;
  assert.deepEqual(value, { files, artifact: originalRef });
  const outboxId = uuidOf(364), { sinkId } = identity;
  const row = ArtifactOutboxStorageRecordSchema.parse({ ...identity, outboxId, artifactId: uuidOf(365), sourceRunId,
    sourceNodeId: nodeId, state: "pending", createdAt: at,
    payload: { schemaHash: deriveSchemaHash(ReadCrmWorksheetArchives.output, "output"), value } });
  database.authority.artifactOutbox.insert(row);
  if (state === "pending") return { row };
  const artifact = publicationRef(sourceRunId, state);
  const prepare = () => database.authority.generatedArtifacts.publication.prepare({ sinkId, updateId: outboxId, expectedGeneration: 0, artifact });
  if (state === "wrong media") assert.throws(prepare, /generated-artifact-media-type-conflict/u);
  else prepare();
  const head = { sinkId, lastOutboxId: outboxId, expectedGeneration: 0, projectedAt: at, contentSha256: artifact.sha256, artifact };
  database.withAuthorityTransaction(repositories => {
    repositories.artifactSinkHeads.record(head);
    repositories.artifactOutbox.markProjected({ outboxId, projectedAt: at });
  });
  return { row, artifact };
}

function assertArchivePublication(publication: GeneratedArtifact, { row, artifact }: ReturnType<typeof seedPublication>): void {
  assert.equal(publication.prepared, null);
  assert.equal(publication.historyCoverage, "complete");
  assert.equal(publication.mediaType, originalRef.mediaType);
  if (artifact === undefined) {
    assert.equal(publication.state, "pending");
    assert.equal(publication.head, null);
    assert.deepEqual(publication.updates, [{ sequence: 1, record: row }]);
    assert.deepEqual(publication.versions, []);
    return;
  }
  assert.equal(publication.state, "ready");
  assert.deepEqual(publication.updates, [{ sequence: 1, record: { ...row, state: "projected", projectedAt: row.createdAt } }]);
  assert.deepEqual(publication.head, { sinkId: row.sinkId, generation: 1, lastOutboxId: row.outboxId, projectedAt: row.createdAt,
    contentSha256: artifact.sha256 });
  assert.deepEqual(publication.versions, [{ state: "verified", artifact }]);
}

function assertArchiveObservation(row: Extract<LogRowWire, { kind: "observed" }>, runId: string, state: ArchiveCase) {
  const destinations = row.displayFields?.filter(field => field.label === "Archive path in Documents");
  const archivePoints = row.points.filter(point => point.field === "worksheets.relativePath");
  const unavailable = "Destination unavailable";
  const expected = state === "cancelled" ? [] : [
    state === "proved" ? `${runId}/${relativePath}` : state === "historical" ? relativePath : unavailable, unavailable,
  ];
  assert.deepEqual(destinations?.map(field => "value" in field && field.value), expected);
  assert.deepEqual(archivePoints.flatMap(point => point.values).map(value => value.state === "allowed" && value.value), expected);
  assert.deepEqual(destinations?.slice(state === "proved" || state === "historical" ? 1 : 0), expected.filter(value => value === unavailable)
    .map(value => ({ direction: "read", label: "Archive path in Documents", value })));
  if (state === "cancelled") {
    assert.deepEqual(row.displayFields?.map(field => [field.label, "value" in field && field.value]), [["Worksheet archives", "1"]]);
    assert.deepEqual(row.points.map(point => [point.field, point.values.map(value => value.state === "allowed" && value.value)]),
      [["worksheetCount", [1]]]);
  }
}

it.each(archiveCases)("serves Documents-relative archive destinations only with owned proof (%s)", async state => {
  const w = await world({ descriptors: { resolve: id => id === descriptor.id ? descriptor : undefined } });
  const at = w.clock.now().toISOString();
  const currentAttempt = state === "old attempt" ? 2 : 1;
  const { runId, traceId, workflow, attempt } = queuedEventOf(w, { seed: 362, workflow: descriptor.id, descriptor,
    attempt: currentAttempt,
    title: "Synthetic archive batch", lifecycle: { state: "terminal", outcome: state === "cancelled" ? "cancelled" : "done", endedAt: at } });
  const source = state !== "foreign" ? runId : queuedEventOf(w, { seed: 363, workflow, descriptor, title: "Synthetic source batch" }).runId;
  const scope = { kind: "task-output", taskId } as const;
  const address = [0, "relativePath"];
  const unrelated = { runId, attempt, spanPath: `${traceId}/${nodeId}#2`, nodeId, taskId, field: "worksheets", path: address };
  w.writer.emit({ t: "data.observed", ts: at, observedAt: at, workflow, runId, traceId, attempt, nodeId, taskId,
    spanPath: `${traceId}/${nodeId}#1`, points: [
      { direction: "read", field: "worksheets", values: [redactObservedEvidenceLeaf(scope,
        { path: "worksheets", field: "worksheets", value: [{ relativePath }, { relativePath: otherPath }] })],
        ...(state === "unrelated origin" ? { origins: [{ path: address, origin: unrelated }] } : {}) },
      { direction: "read", field: "worksheetCount", values: [redactObservedEvidenceLeaf(scope,
        { path: "worksheetCount", field: "worksheetCount", value: 1 })] },
    ] });
  const { database } = otherConnection(w);
  try {
    assert.equal(database.authority.runs.get(runId)?.envelope.attempt, currentAttempt);
    const seeded = seedPublication(database, source, at, state);
    const fileId = `sink:documents-file-${source}`;
    const publication = database.authority.generatedArtifacts.get(fileId);
    assert.ok(publication);
    assertArchivePublication(publication, seeded);
    const runDetail = createOperatorRunDetail({ database, stateRoot: w.stateRoot, timeline: w.timeline, projection: w.projection,
      runReader: w.runReader, canonical: { database, reader: w.runReader, descriptors: { resolve: id => id === workflow ? descriptor : undefined } } });
    const app: DashboardApp = new Hono();
    registerTrustRoutes(app, { runDetail });
    const response = await app.request(`/api/v1/runs/${runId}/logs`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), "application/json");
    const section = RunDetailSectionResponseSchema.parse(await response.json());
    assert.ok(section.section === "logs");
    const row = section.payload.rows?.find(candidate => candidate.kind === "observed");
    assert.ok(row?.kind === "observed");
    assert.equal(row.attempt, attempt);
    assert.equal(row.native?.runId, runId);
    assertArchiveObservation(row, runId, state);
    assert.deepEqual(database.authority.generatedArtifacts.get(fileId), publication);
  } finally { database.close(); }
});
