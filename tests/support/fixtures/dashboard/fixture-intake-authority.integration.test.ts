import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { WORKFLOW_RECORDS } from "../../../../src/backend/app/registries/workflow-descriptors.js";
import { readArtifactBytes } from "../../../../src/backend/processing/spreadsheet/spreadsheet-grid.js";
import { buildIntakeManifest } from "../../../../src/rules/intake/manifest-build.js";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { createDailyRecordsReader } from "../../../../src/backend/runs/queries/daily-records.js";
import { readRerunValues } from "../../../../src/backend/runs/start/rerun-values.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { ActivityReportSelectionSchema } from "../../../../src/models/dashboard/activity.js";
import { DailyRecordsWireSchema } from "../../../../src/models/dashboard/daily-records.js";
import { DashboardDayWireSchema } from "../../../../src/models/dashboard/projection.js";
import { IntakeSessionSchema } from "../../../../src/models/intake/session.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { compileWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { personLookupIntake, personLookupWorkflow } from "../../../../src/workflows/person-lookup/workflow.js";
import { disposeHttpRouteHarness, harness, OPERATOR_JSON_HEADERS } from "../../helpers/backend/http-route-harness.js";
import { personLookupQueuedRun } from "../../helpers/phase1f-executor-harness.js";
import { HASH_A, NOW, UUID_4, UUID_5, UUID_7, UUID_8 } from "../phase1c-contract-fixtures.js";
import { RUN_SESSION } from "../phase1f-run-fixtures.js";
import { testRunService } from "../run-lifecycle-fixtures.js";

afterEach(disposeHttpRouteHarness);

it("reads a stored intake batch in Queue, Logs, Records, Analytics and Rerun without creating more runs", async () => {
  const { app, database, clock, projection, artifacts } = await harness();
  const origin = { kind: "intake-manifest", intakeManifestId: UUID_5, actorId: LOCAL_OPERATOR_ACTOR_ID };
  database.authority.runSessions.insert({ ...RUN_SESSION, origin });
  const run = RunRecordSchema.parse({ ...personLookupQueuedRun(), sessionId: RUN_SESSION.sessionId });
  const { runId } = run.envelope;
  const artifact = await artifacts.put(new TextEncoder().encode("Employee ID\n10873698\n"), { mediaType: "text/csv" });
  const manifest = buildIntakeManifest({
    manifestId: UUID_5, workflow: run.envelope.workflow, createdAt: NOW,
    source: { artifactId: artifact.id, sha256: artifact.sha256, originalName: "synthetic.csv" },
    mappingFingerprint: HASH_A, mappingSnapshotHash: HASH_A, intakeProjectionFingerprint: personLookupIntake.fingerprint,
    workflowContractFingerprint: run.envelope.contractFingerprint, canonicalInputSchemaHash: run.input.parsed.schemaHash,
    sourceRows: 1, valid: [{ sourceRow: 1, itemId: run.envelope.itemId, inputHash: HASH_A, parsedInput: run.input.parsed.value }],
    currentRejects: new Map(), rejectionHistory: [], corrections: [], exclusions: [],
  });
  const session = database.authority.intakeSessions.create({
    intakeSessionId: UUID_4, workflow: run.envelope.workflow, actorId: LOCAL_OPERATOR_ACTOR_ID, artifact,
    reservedManifestId: UUID_5, sourceName: manifest.source.originalName, sheet: "default", headerRowIndex: 0,
    bindings: [], constants: [], corrections: [], exclusions: [], state: "mapping", validation: { state: "none" },
    version: 1, createdAt: NOW, updatedAt: NOW,
  });
  const { reservedManifestId, sourceName, ...early } = session;
  assert.equal(reservedManifestId, UUID_5);
  assert.equal(sourceName, "synthetic.csv");
  assert.deepEqual(IntakeSessionSchema.parse(early), early);
  assert.equal(IntakeSessionSchema.safeParse({ ...early, artifact: artifact.id }).success, false);
  assert.equal(IntakeSessionSchema.safeParse({ ...early, rows: [] }).success, false);
  assert.equal(IntakeSessionSchema.safeParse({ ...early, columns: [] }).success, false);
  assert.equal(IntakeSessionSchema.safeParse({ ...early, exclusions: [{ sourceRow: 1, reason: "", excludedAt: NOW }] }).success, false);
  assert.throws(() => database.authority.intakeSessions.update(session), /expected predecessor/u);
  database.authority.intakeManifests.insert(manifest);
  const submitted = database.authority.intakeSessions.update({ ...session, version: 2, state: "enqueued", intakeManifestId: UUID_5 });
  const bytes = await readArtifactBytes(() => artifacts.open(artifact));
  database.authority.runs.enqueue(run);
  createTimelineEmitter({ repository: database.authority.timelineEvents, clock, pid: 4243 })
    .emit(runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Person lookup" }));
  const reader = testRunService(database, clock);
  assert.equal(reader.transition({ commandId: UUID_7, runId, expectedVersion: run.version,
    lifecycle: { state: "terminal", outcome: "cancelled", endedAt: clock.now().toISOString() } }).state, "applied");
  projection.ingestFromTimeline();
  projection.ingestAuthority();
  const day = NOW.slice(0, 10);
  const generation = database.getMeta().authorityGeneration;
  const queue = DashboardDayWireSchema.parse(await (await app.request(`/api/v1/dashboard?day=${day}`)).json());
  assert.deepEqual(queue.queueSurfaces.map(row => row.runId), [runId]);
  const row = queue.queueSurfaces[0];
  assert.ok(row.session.state === "present");
  assert.deepEqual(row.session.origin, origin);
  assert.equal(row.session.sessionId, RUN_SESSION.sessionId);
  assert.equal(row.workflowId, run.envelope.workflow);
  assert.equal(row.itemId, run.envelope.itemId);
  assert.equal(row.actorId, LOCAL_OPERATOR_ACTOR_ID);
  assert.equal(row.descriptorHash, run.envelope.contractFingerprint);
  assert.equal(row.configFingerprint, run.envelope.configFingerprint);
  assert.equal(row.dryRun, run.envelope.dryRun);
  const logs = await app.request(`/api/v1/runs/${runId}/logs`);
  assert.equal(logs.status, 200);
  const records = createDailyRecordsReader({ database, records: WORKFLOW_RECORDS, sourceIdentity: "synthetic-profile", clock, personKey: "f".repeat(64), labels: {} });
  const page = DailyRecordsWireSchema.parse(await records.read({ month: day.slice(0, 7), from: day, to: day }));
  assert.deepEqual(page.rows.map(record => record.runId), [runId]);
  const activity = await app.request(`/api/v1/reports/activity?from=${day}&to=${day}`);
  assert.equal(ActivityReportSelectionSchema.parse(await activity.json()).totalRuns, 1);
  const stored = database.authority.runs.get(runId);
  assert.ok(stored);
  const { descriptor } = compileWorkflow(personLookupWorkflow);
  const values = readRerunValues({ database, reader, descriptors: { resolve: () => descriptor } }, { runId, expectedVersion: stored.version });
  assert.ok(values.state === "available", JSON.stringify(values));
  assert.equal(values.snapshot.source.runId, runId);
  assert.equal(database.getMeta().authorityGeneration, generation);
  assert.deepEqual(stored.input.parsed.protectedBindings, []);
  assert.deepEqual(database.authority.runs.listByWorkflow(run.envelope.workflow).map(record => record.envelope.runId), [runId]);
  const deletion = await app.request("/api/v1/commands", {
    method: "POST", headers: OPERATOR_JSON_HEADERS,
    body: JSON.stringify({ commandId: UUID_8, requestedAt: clock.now().toISOString(), requestedBy: LOCAL_OPERATOR_ACTOR_ID,
      source: "dashboard", family: "run", type: "delete", target: { runId, expectedVersion: stored.version } }),
  });
  assert.equal(deletion.status, 200);
  assert.equal(database.authority.runs.get(runId), undefined);
  assert.ok(database.authority.deletedRuns.get(runId));
  assert.deepEqual(database.authority.intakeSessions.get(UUID_4), submitted);
  assert.deepEqual(database.authority.intakeManifests.get(UUID_5), manifest);
  assert.deepEqual(await readArtifactBytes(() => artifacts.open(artifact)), bytes);
});
