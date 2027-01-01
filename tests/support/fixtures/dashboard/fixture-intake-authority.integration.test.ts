import assert from "node:assert/strict";
import { readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CommandRequestSchema, CommandResultSchema } from "../../../../src/rules/commands/commands.js";
import { createBoundProfileFixture } from "../../helpers/admission-fixture.js";
import { inventoryRowOrder } from "../storage/historical-recent-schema.js";
import { it, onTestFinished } from "vitest";
import { WORKFLOW_RECORDS } from "../../../../src/backend/app/registries/workflow-descriptors.js";
import { readArtifactBytes } from "../../../../src/backend/processing/spreadsheet/spreadsheet-grid.js";
import { buildIntakeManifest } from "../intake-manifest.js";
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
import { RunDetailWireSchema } from "../../../../src/models/dashboard/run-detail.js";
import { personLookupDescriptor } from "../../helpers/registered-workflows.js";
import { personLookupIntake } from "../../../../src/workflows/person-lookup/workflow.js";
import { disposeHttpRouteHarness, harness, OPERATOR_JSON_HEADERS } from "../../helpers/backend/http-route-harness.js";
import { personLookupQueuedRun } from "../../helpers/phase1f-executor-harness.js";
import { HASH_A, HASH_B, NOW, UUID_1, UUID_4, UUID_5, UUID_6, UUID_7, UUID_8 } from "../phase1c-contract-fixtures.js";
import { RUN_INPUT, RUN_SESSION, sequentialIdFactory } from "../phase1f-run-fixtures.js";
import { testRunService } from "../run-lifecycle-fixtures.js";

async function storedBatch() {
  const profile = await createBoundProfileFixture();
  onTestFinished(async () => {
    await disposeHttpRouteHarness();
    await profile.close();
  });
  const ids = sequentialIdFactory("c");
  const opens: number[] = [];
  const observeArtifactOpen = () => opens.push(1);
  const options = { descriptors: [personLookupDescriptor], ids, observeArtifactOpen, profileFixture: async () => ({ ...profile, close: () => Promise.resolve() }) };
  const warm = await harness(options);
  async function reopen() {
    await disposeHttpRouteHarness();
    const cold = await harness({ ...options, reopen: true });
    cold.projection.rebuildFromTimeline();
    cold.projection.rebuildFromAuthority();
    return cold;
  }
  const { database, clock, projection, artifacts } = warm;
  const origin = { kind: "intake-manifest", intakeManifestId: UUID_5, actorId: LOCAL_OPERATOR_ACTOR_ID };
  database.authority.runSessions.insert({ ...RUN_SESSION, origin });
  const run = RunRecordSchema.parse({ ...personLookupQueuedRun(), sessionId: RUN_SESSION.sessionId });
  const second = RunRecordSchema.parse({
    ...run, envelope: { ...run.envelope, runId: UUID_6, itemId: UUID_1, traceId: "pl-170000-6666" },
    input: { ...run.input, raw: { emplId: "10998801" },
      parsed: { ...run.input.parsed, value: { ...RUN_INPUT.parsed.value, emplId: "10998801" } } },
  });
  const members = [run, second];
  const artifact = await artifacts.put(new TextEncoder().encode("Employee ID\n10873698\n10998801\n"), { mediaType: "text/csv" });
  const manifest = buildIntakeManifest({
    manifestId: UUID_5, workflow: run.envelope.workflow, createdAt: NOW,
    source: { artifactId: artifact.id, sha256: artifact.sha256, originalName: "synthetic.csv" },
    mappingFingerprint: HASH_A, mappingSnapshotHash: HASH_A, intakeProjectionFingerprint: personLookupIntake.fingerprint,
    workflowContractFingerprint: run.envelope.contractFingerprint, canonicalInputSchemaHash: run.input.parsed.schemaHash,
    sourceRows: 2, valid: members.map(({ envelope, input }, index) => ({
      sourceRow: index + 1, itemId: envelope.itemId, inputHash: index === 0 ? HASH_A : HASH_B, parsedInput: input.parsed.value,
    })),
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
  const emitter = createTimelineEmitter({ repository: database.authority.timelineEvents, clock, pid: 4243 });
  const reader = testRunService(database, clock);
  const publication = { actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Person lookup" };
  for (const member of members) {
    database.authority.runs.enqueue(member);
    database.authority.runStateFacts.admit(member.envelope.runId, { kind: "admitted", ...publication, subtitle: null });
    emitter.emit(runQueuedSpanEvent({ run: member, ...publication }));
    assert.equal(reader.transition({ commandId: member === run ? UUID_7 : UUID_6, runId: member.envelope.runId, expectedVersion: member.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: clock.now().toISOString() } }).state, "applied");
  }
  projection.ingestFromTimeline();
  projection.ingestAuthority();
  return { warm, reopen, ids, opens, members, run, second, manifest, submitted, artifact, bytes, origin };
}

it("reads a stored intake batch in Queue, Logs, Records, Analytics and Rerun without creating more runs", async () => {
  const { warm, reopen, ids, members, run, second, manifest, submitted, artifact, bytes, origin } = await storedBatch();
  const { runId } = run.envelope;
  const runIds = members.map(member => member.envelope.runId).sort();
  const day = NOW.slice(0, 10);
  assert.equal(manifest.createdAt, NOW);
  const generation = warm.database.getMeta().authorityGeneration;
  const minted = ids.minted();
  let current = warm;
  for (const restart of [false, true]) {
    if (restart) current = await reopen();
    const response = await current.app.request(`/api/v1/dashboard?day=${day}`);
    assert.equal(response.status, 200);
    const queue = DashboardDayWireSchema.parse(await response.json());
    assert.equal(queue.day, day);
    assert.deepEqual(queue.queueSurfaces.map(row => row.runId).sort(), runIds);
    assert.deepEqual(queue.queueSurfaces.map(row => row.itemId).sort(), manifest.validRows.map(row => row.itemId).sort());
    for (const row of queue.queueSurfaces) {
      assert.ok(row.session.state === "present");
      assert.deepEqual(row.session.origin, origin);
      assert.equal(row.session.sessionId, RUN_SESSION.sessionId);
      assert.equal(row.workflowId, run.envelope.workflow);
      assert.equal(row.itemId, members.find(member => member.envelope.runId === row.runId)?.envelope.itemId);
      assert.equal(row.actorId, LOCAL_OPERATOR_ACTOR_ID);
      assert.equal(row.descriptorHash, run.envelope.contractFingerprint);
      assert.equal(row.configFingerprint, run.envelope.configFingerprint);
      assert.equal(row.dryRun, run.envelope.dryRun);
    }
    assert.equal(current.database.getMeta().authorityGeneration, generation);
    assert.deepEqual(ids.minted(), minted);
  }
  const { app, database, clock } = current;
  const reader = testRunService(database, clock);
  const detail = await app.request(`/api/v1/runs/${runId}`);
  assert.equal(RunDetailWireSchema.parse(await detail.json()).header.workflowId, run.envelope.workflow);
  const logs = await app.request(`/api/v1/runs/${runId}/logs`);
  assert.equal(logs.status, 200);
  const records = createDailyRecordsReader({ database, records: WORKFLOW_RECORDS, sourceIdentity: "synthetic-profile", clock, personKey: "f".repeat(64), labels: {} });
  const page = DailyRecordsWireSchema.parse(await records.read({ month: day.slice(0, 7), from: day, to: day }));
  assert.deepEqual(page.rows.map(record => record.runId).sort(), runIds);
  assert.deepEqual(page.rows.map(record => record.workflowId), members.map(member => member.envelope.workflow));
  const activity = await app.request(`/api/v1/reports/activity?from=${day}&to=${day}`);
  const report = ActivityReportSelectionSchema.parse(await activity.json());
  assert.equal(report.totalRuns, 2);
  assert.equal(report.workflows.find(row => row.workflowId === run.envelope.workflow)?.runs, 2);
  const stored = database.authority.runs.get(runId);
  assert.ok(stored);
  const descriptors = { resolve: (id: string) => id === personLookupDescriptor.id ? personLookupDescriptor : undefined };
  const values = readRerunValues({ database, reader, descriptors }, { runId, expectedVersion: stored.version });
  assert.ok(values.state === "available", JSON.stringify(values));
  assert.equal(values.snapshot.source.runId, runId);
  assert.equal(values.snapshot.source.workflow, run.envelope.workflow);
  assert.equal(database.getMeta().authorityGeneration, generation);
  assert.deepEqual(stored.input.parsed.protectedBindings, []);
  assert.deepEqual(database.authority.runs.listByWorkflow(run.envelope.workflow).map(record => record.envelope.runId).sort(), runIds);
  assert.deepEqual(ids.minted(), minted);
  const survivor = database.authority.runs.get(second.envelope.runId);
  assert.ok(survivor);
  const deletion = await app.request("/api/v1/commands", {
    method: "POST", headers: OPERATOR_JSON_HEADERS,
    body: JSON.stringify({ commandId: UUID_8, requestedAt: clock.now().toISOString(), requestedBy: LOCAL_OPERATOR_ACTOR_ID,
      source: "dashboard", family: "run", type: "delete", target: { runId, expectedVersion: stored.version } }),
  });
  assert.equal(deletion.status, 200);
  assert.equal(CommandResultSchema.parse(await deletion.json()).state, "applied");
  assert.equal(database.authority.runs.get(runId), undefined);
  assert.ok(database.authority.deletedRuns.get(runId));
  const { database: cold, artifacts } = await reopen();
  assert.equal(cold.authority.runs.get(runId), undefined);
  assert.ok(cold.authority.deletedRuns.get(runId));
  assert.deepEqual(cold.authority.runs.listByWorkflow(run.envelope.workflow), [survivor]);
  assert.deepEqual(cold.authority.runSessions.get(RUN_SESSION.sessionId), { ...RUN_SESSION, origin, groupInQueue: false, version: 1 });
  assert.deepEqual(cold.authority.intakeSessions.get(UUID_4), submitted);
  assert.deepEqual(cold.authority.intakeManifests.get(UUID_5), manifest);
  assert.deepEqual(await readArtifactBytes(() => artifacts.open(artifact)), bytes);
});

function inventory(path: string) {
  const raw = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = raw.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    return tables.map(({ name }) => {
      if (typeof name !== "string" || !/^[a-z_]+$/u.test(name)) throw new Error("invalid native table name");
      return { name, rows: raw.prepare(`SELECT * FROM ${name} ORDER BY ${inventoryRowOrder(name)}`).all() };
    });
  } finally {
    raw.close();
  }
}

it("replays an applied intake enqueue after restart without reading its missing source or changing storage", async () => {
  const { warm, reopen, ids, opens, members, artifact } = await storedBatch();
  const { database, stateRoot } = warm;
  const payload = { dryRun: false, reviewBinding: HASH_A };
  const request = CommandRequestSchema.parse({ commandId: UUID_8, requestedAt: NOW, requestedBy: LOCAL_OPERATOR_ACTOR_ID,
    source: "dashboard", family: "intake", type: "enqueue-intake-manifest", target: { intakeSessionId: UUID_4, expectedVersion: 1 }, payload });
  const target = { family: "intake", intakeSessionId: UUID_4 };
  const affectedTargets = [target, ...members.map(member => ({ family: "run", runId: member.envelope.runId }))];
  const result = CommandResultSchema.parse({ state: "applied", commandId: request.commandId, affectedTargets });
  database.authority.commands.insert(request);
  database.authority.commandAudits.insert({ auditId: UUID_1, request, completedAt: NOW, result,
    versionChanges: [{ target, before: 1, after: 2 }], affectedDependencyIds: [] });
  const path = join(stateRoot, "state.db");
  const before = inventory(path);
  const generation = database.getMeta().authorityGeneration;
  const minted = ids.minted();
  const root = join(stateRoot, "artifacts");
  const source = join(root, `${artifact.sha256}.artifact`);
  assert.ok(readFileSync(source).length > 0);
  unlinkSync(source);
  const files = () => readdirSync(root).sort().map(name => ({ name, bytes: readFileSync(join(root, name)) }));
  const remaining = files();
  const reads = opens.length;
  const cold = await reopen();
  const post = (body: unknown) => cold.app.request("/api/v1/commands", { method: "POST", headers: OPERATOR_JSON_HEADERS, body: JSON.stringify(body) });
  const replay = await post(request);
  assert.equal(replay.status, 200);
  assert.deepEqual(CommandResultSchema.parse(await replay.json()), { ...result, state: "already-applied" });
  const divergent = await post({ ...request, payload: { ...payload, dryRun: true } });
  assert.equal(divergent.status, 422);
  const refused = CommandResultSchema.parse(await divergent.json());
  assert.ok(refused.state === "rejected");
  assert.equal(refused.code, "command-divergent");
  assert.equal(refused.message, "Cannot replay a changed spreadsheet request");
  assert.deepEqual(inventory(path), before);
  assert.equal(cold.database.getMeta().authorityGeneration, generation);
  assert.deepEqual(ids.minted(), minted);
  assert.equal(opens.length, reads);
  assert.deepEqual(cold.artifactSourceReads, []);
  assert.deepEqual(files(), remaining);
});
