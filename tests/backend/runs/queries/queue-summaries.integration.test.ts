import { afterAll, it, describe, vi } from "vitest";
import { Hono } from "hono";
import { composeActivity } from "../../../../src/backend/app/composition/dashboard/activity.js";
import * as delegationAuthority from "../../../../src/backend/storage/sqlite/delegation-authority.js";
import { registerActivityRoutes } from "../../../../src/backend/transports/http/routes/activity.js";
import type { DashboardApp } from "../../../../src/backend/transports/http/routes/api-types.js";
import { ActivityPopulationSelectionSchema } from "../../../../src/models/dashboard/activity-population.js";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { createSubjectTitleTestWorld } from "../../../support/helpers/backend/subject-title-world.js";
import { testAdmittedWorker } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { fenceWriteFixture } from "../../../support/helpers/write-fence-fixture.js";
import { default as assert } from 'node:assert/strict';
import { createOperatorProjection, createOperatorRunDetail } from '../../../../src/backend/app/composition/dashboard/operator.js';
import { RunRecordService } from '../../../../src/backend/runs/lifecycle/run-record-service.js';
import { buildRunDetail } from '../../../../src/backend/runs/queries/run-detail.js';
import { queryActivitySummaries } from '../../../../src/backend/runs/queries/activity-summaries.js';
import { queryQueueSummaries } from '../../../../src/backend/runs/queries/queue-summaries.js';
import { composeQueueSummaries } from "../../../../src/backend/app/composition/dashboard/queue-summaries.js";
import { createTimelineEmitter } from '../../../../src/backend/storage/events/timeline-emitter.js';
import { createTransactionHistory } from '../../../../src/backend/storage/sqlite/transaction-history.js';
import { RunRecordSchema } from '../../../../src/models/run/record.js';
import { SearchPersonOrgOutputSchema } from '../../../../src/models/systems/ucpath/search-person-org.js';
import { deriveSchemaHash } from '../../../../src/models/validation/schema-bound-value.js';
import { RunCheckpointRecordSchema } from '../../../../src/models/workflow/checkpoint.js';
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { workflowProjections } from "../../../../src/workflow-kit/workflow.js";
import { foundationFixture, HASH, id, NOW, failure as failure_m3, terminalizeFixtureFailure } from '../../../support/helpers/database-foundation/fixtures.js';
import { personLookupDescriptor } from '../../../support/helpers/registered-workflows.js';

import { activityReportCsv } from "../../../../src/backend/runs/queries/activity-export.js";

import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { summaryFixture } from "../../../support/helpers/backend/served-database-surfaces-fixtures.js";

import readXlsxFile from "read-excel-file/node";

import { composeOperatorXlsxWorkbook } from "../../../../src/backend/runs/exports/operator-xlsx-workbook.js";

import { ledgerCommitFixture } from "../../../support/fixtures/ledger-projection-fixtures.js";

import { AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";
import { atomicWriteCheckpoint } from "../../../support/helpers/timeline-write-fixture.js";


import { DatabaseSync } from "node:sqlite";
import { activityDatePartAtInstant } from "../../../../src/models/dashboard/activity-volume.js";

import { visitActivitySummaryRange } from "../../../../src/backend/runs/queries/activity-summaries.js";
import { PACIFIC_TIME_ZONE } from "../../../../src/models/dashboard/search-calendar.js";
import { makeWorld, receiptWithWarningsOf } from "../../../support/helpers/backend/dashboard-harness.js";

import { randomUUID } from "node:crypto";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";
import { canonicalChildExecution } from "../../../support/helpers/backend/canonical-child-execution.js";
import { childContinuationModules, childContinuationRoot, childExecutionStores } from "../../../support/fixtures/child-execution-workflows.js";
import { executeSettingsCommand } from "../../../../src/backend/runs/commands/settings-command.js";
import { createSettingsApplicationExecutor } from "../../../../src/backend/runs/commands/settings-service.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import { deriveSettingsPatchFingerprint, SETTINGS_SCHEMA_HASH } from "../../../../src/models/config/settings.js";
import { createCredentialStore } from "../../../support/helpers/synthetic-storage-admission.js";

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());

{

it("keeps the resolved subject and operator label distinct in the derived summary day", async () => {
const f = await foundationFixture({ profileFixture: profileFixtures.create });
const { descriptor: subjectDescriptor } = createSubjectTitleTestWorld();
try {
  const runId = id(720);
  f.db.authority.runs.enqueue(RunRecordSchema.parse({ ...f.run,
    envelope: { ...f.run.envelope, runId, itemId: runId, enqueuedAt: NOW,
      descriptorVersion: subjectDescriptor.version, contractFingerprint: subjectDescriptor.contractFingerprint },
    input: { ...f.run.input, raw: { emplId: '10000000' },
      parsed: { ...f.run.input.parsed, value: { emplId: '10000000', keepNonHdh: false, includeCrmDates: false }, protectedBindings: [] } },
    lifecycle: { state: 'queued' }, claimGeneration: 0, version: 1, createdAt: NOW, updatedAt: NOW,
  }));
  const pool = f.db.authority.workerPools.get("person-lookup"); assert.ok(pool);
  const worker = testAdmittedWorker(f.db, f.clock, { path: f.path, workflow: "person-lookup", poolIndex: 2,
    browserSystems: workflowProjections(personLookupDescriptor).systems });
  const { workerId } = worker;
  const claim = f.db.authority.runs.claimNext({ workflow: 'person-lookup', workerId, now: NOW });
  assert.equal(claim.state, 'claimed');
  if (claim.state !== 'claimed') throw new Error('fixture-not-claimed');
  assert.equal(claim.run.envelope.runId, runId);
  const validating = f.db.authority.runs.transition({ runId, expectedVersion: claim.run.version,
    claim: { workerId, claimGeneration: 1 },
    lifecycle: { state: 'validating', workerId, claimedAt: NOW, heartbeatAt: NOW }, now: NOW });
  assert.equal(validating.state, 'applied');
  if (validating.state !== 'applied') throw new Error('fixture-not-validating');
  const running = f.db.authority.runs.transition({ runId, expectedVersion: validating.run.version,
    claim: { workerId, claimGeneration: 1 },
    lifecycle: { state: 'running', workerId, claimedAt: NOW, heartbeatAt: NOW, currentNodeId: 'searching' }, now: NOW });
  assert.equal(running.state, 'applied');
  if (running.state !== 'applied') throw new Error('fixture-not-running');
  const e = running.run.envelope;
  createTimelineEmitter({ repository: f.db.authority.timelineEvents, clock: f.clock, pid: 4242, uuid: () => id(722) }).emit({
    t: 'run.queued', kind: 'run', ts: NOW, workflow: e.workflow, runId, attempt: e.attempt,
    traceId: e.traceId, spanPath: e.traceId, itemId: e.itemId, shape: e.shape, priority: e.priority,
    dryRun: e.dryRun, actorId: 'local-operator', title: 'Synthetic ingress title',
    descriptorVersion: e.descriptorVersion, contractFingerprint: e.contractFingerprint,
    resolvedInstance: e.resolvedInstance, configFingerprint: e.configFingerprint, configSnapshotId: e.configSnapshotId,
  });
  const reader = new RunRecordService({ database: f.db, clock: f.clock, ids: { uuid: () => id(723) }, publishQueued: () => {} });
  const ledger = createTransactionHistory(f.db.authority);
  const descriptors = { resolve: (workflow: string) => workflow === 'person-lookup' ? subjectDescriptor : undefined };
  const servedReader: Parameters<typeof createOperatorProjection>[0]["reader"] = { read: reader.read.bind(reader), list: reader.list.bind(reader), withRunTreeSnapshot: reader.withRunTreeSnapshot.bind(reader),
    summaries: { ...composeQueueSummaries(f.db),
      activity: (from, to) => queryActivitySummaries(f.db, { from, to, generatedAt: NOW }, { ledger, descriptors }) },
  };
  const projection = createOperatorProjection({ database: f.db, stateRoot: f.root, clock: f.clock,
    appVersion: '0.1.0', descriptorSetHash: FingerprintSchema.parse(HASH), ledger, descriptors, reader: servedReader });
  projection.rebuildFromTimeline();
  assert.equal(projection.health().state, 'live');

  const detailDeps = { ...createOperatorRunDetail({ database: f.db, stateRoot: f.root, projection, runReader: reader }), descriptors };
  const observe = (stage: string) => {
    const canonical = projection.queueSurface(runId);
    servedReader.list = () => { throw new Error('whole-history-read-forbidden'); };
    const served = projection.buildDashboardDayWire('2026-09-09').queueSurfaces.find(r => r.runId === runId);
    servedReader.list = reader.list.bind(reader);
    const detail = buildRunDetail(detailDeps, runId);
    assert.ok(canonical && served);
    return { stage, canonicalTitle: canonical.title, servedTitle: served.title,
      detailTitle: detail.header.title, canonicalDisplayName: canonical.displayName, servedDisplayName: served.displayName };
  };
  const before = observe('before-checkpoint');
  assert.equal(before.canonicalTitle, 'Synthetic ingress title');
  assert.equal(before.servedTitle, before.canonicalTitle);
  assert.equal(before.detailTitle, before.canonicalTitle);
  const selected = { emplId: '10000000', name: 'Synthetic Resolved Subject', department: 'Synthetic Department', jobTitle: 'Synthetic Role', employeeStatus: 'active', hrStatus: 'Active', startDate: "", effectiveDate: "", terminationDate: "", terminationReason: "",
hdh: true };
  const value = SearchPersonOrgOutputSchema.parse({ results: [selected], selection: { status: 'resolved', selected, candidateEids: [selected.emplId] } });
  const checkpoint = RunCheckpointRecordSchema.parse({ workflowId: e.workflow, itemId: e.itemId, runId,
    nodeId: 'searching', attempt: e.attempt, claimGeneration: running.run.claimGeneration,
    output: { schemaHash: deriveSchemaHash(SearchPersonOrgOutputSchema, 'output'), value },
    descriptorVersion: subjectDescriptor.version, contractFingerprint: subjectDescriptor.contractFingerprint,
    implFingerprint: HASH, provenance: [], writtenAt: NOW });
  f.db.authority.runCheckpoints.insert(checkpoint);
  const resolved = observe('after-checkpoint');
  assert.equal(resolved.canonicalTitle, selected.name);
  assert.equal(resolved.servedTitle, selected.name);
  assert.equal(resolved.detailTitle, selected.name);
  const renamed = f.db.authority.runs.updatePresentation({ runId, expectedVersion: running.run.version, displayName: 'Synthetic Operator Rename', now: NOW });
  assert.equal(renamed.state, 'applied');
  const afterRename = observe('after-rename');
  assert.equal(afterRename.canonicalTitle, selected.name);
  assert.equal(afterRename.servedTitle, selected.name);
  assert.equal(afterRename.detailTitle, 'Synthetic Operator Rename');
  assert.deepEqual(afterRename.canonicalDisplayName, { state: 'present', value: 'Synthetic Operator Rename' });
  assert.deepEqual(afterRename.servedDisplayName, afterRename.canonicalDisplayName);
} finally { await f.dispose(); }
});
}

{

it("serializes only safe Queue facts and aggregate Activity values",async ()=>{
  const f=await foundationFixture({ profileFixture: profileFixtures.create });try{

    const queue=queryQueueSummaries(f.db,{limit:10});
    const report=queryActivitySummaries(f.db,{from:"2026-09-09",to:"2026-09-09",generatedAt:f.run.createdAt},{descriptors:{resolve:()=>undefined},ledger:{foldActivityRange:()=>({systems:[]})}});
    const serialized=JSON.stringify({queue,report});
    for(const forbidden of ['"person":','"identity":','"sourceDigest":','"configFingerprint":'])assert.ok(!serialized.includes(forbidden));
    assert.deepEqual(report.people,{state:"present",distinct:0,evidenceRows:0});
  }finally{await f.dispose();}
});
}

{

it("keeps JSON, CSV and XLSX write evidence through restart and terminal run deletion", async () => {
  const f = await foundationFixture({ profileFixture: profileFixtures.create });
  let database = f.db;
  try {
    const run = f.run;
    const commit = ledgerCommitFixture(78, { runId: run.envelope.runId, workflowId: run.envelope.workflow,
      itemId: run.envelope.itemId, traceId: run.envelope.traceId, configFingerprint: run.envelope.configFingerprint, confirmedAt: NOW });
    assert.equal(fenceWriteFixture(database, { intent: commit.intent, attempt: commit.attempt }, f.path).state, "fenced");
    database.commitWriteAttempt(commit.commit, { ...atomicWriteCheckpoint(commit.commit),
      descriptorVersion: run.envelope.descriptorVersion, contractFingerprint: run.envelope.contractFingerprint });
    const read = () => {
      const db = database;
      const reader = new RunRecordService({ database: db, clock: f.clock, ids: { uuid: () => id(8850) }, publishQueued: () => {} });
      const ledger = createTransactionHistory(db.authority);
      const descriptors = { resolve: () => undefined };
      return createOperatorProjection({ database: db, stateRoot: f.root, clock: f.clock, appVersion: "0.1.0",
        descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), ledger, descriptors,
        reader: { read: reader.read.bind(reader), list: reader.list.bind(reader), withRunTreeSnapshot: reader.withRunTreeSnapshot.bind(reader),
          summaries: { ...composeQueueSummaries(db),
            activity: (from, to) => queryActivitySummaries(db, { from, to, generatedAt: NOW }, { ledger, descriptors }) } },
      }).buildActivityReportWire("2026-01-01", "2026-09-30");
    };

    const reader = new RunRecordService({ database, clock: f.clock, ids: { uuid: () => id(8850) }, publishQueued: () => {} });
    for (const terminal of [run]) {
      const cancelled = reader.transition({ commandId: id(8851), runId: terminal.envelope.runId,
        expectedVersion: terminal.version, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW } });
      assert.equal(cancelled.state, "applied");
      if (cancelled.state !== "applied" || cancelled.run.lifecycle.state !== "running") throw new Error("cancellation fixture did not retain its worker claim");
      assert.equal(reader.terminalize({ commandId: id(8856), kind: "cancelled",
        runId: terminal.envelope.runId, expectedVersion: cancelled.run.version,
        claim: { workerId: cancelled.run.lifecycle.workerId, claimGeneration: cancelled.run.claimGeneration },
        endedAt: NOW }, personLookupDescriptor).state, "applied");
    }
    const before = read();
    const beforeGeneration = database.getMeta().authorityGeneration;
    assert.equal(before.totalRuns, 1);
    assert.equal(before.volume?.coveredRuns, before.totalRuns);
    assert.equal(before.volume?.buckets.reduce((total, bucket) => total + bucket.runs, 0), before.totalRuns);
    assert.equal(before.ledger.systems[0]?.entries, 1);
    database.close();
    database = AuthorityDatabase.open({ path: f.path, busyTimeoutMs: 250, migrationOwner: "summary-export-reopen" }, f.clock);
    const reopenedReader = new RunRecordService({ database, clock: f.clock, ids: { uuid: () => id(8852) }, publishQueued: () => {} });
    const retained = database.authority.runs.get(run.envelope.runId);
    assert.ok(retained);
    assert.equal(read().totalRuns, 1);
    assert.equal(reopenedReader.delete({ commandId: id(8853), runId: retained.envelope.runId,
      expectedVersion: retained.version }).state, "deleted");
    const after = read();
    const afterGeneration = database.getMeta().authorityGeneration;
    assert.equal(after.totalRuns, 0);
    assert.equal(after.volume?.coveredRuns, after.totalRuns);
    assert.equal(after.volume?.buckets.reduce((total, bucket) => total + bucket.runs, 0), after.totalRuns);
    assert.deepEqual(after.ledger, before.ledger);
    for (const { report, authorityGeneration } of [
      { report: before, authorityGeneration: beforeGeneration },
      { report: after, authorityGeneration: afterGeneration },
    ]) {
      const csv = activityReportCsv(report);
      const workbook = await composeOperatorXlsxWorkbook({ selection: { kind: "activity", snapshot: {
        from: report.from, to: report.to, generatedAt: report.generatedAt,
        sourceIdentity: database.getSourceDatabaseIdentity(), totalRuns: report.totalRuns,
        authorityGeneration, reportDigest: sha256Hex(canonicalJsonStringify(report)),
      } }, report });
      const sheets = await readXlsxFile(workbook.bytes);
      assert.deepEqual(sheets.find(sheet => sheet.sheet === "Ledger")?.data.slice(1), [["ucpath", 1, 1, 0]]);
      assert.match(csv, /ucpath,1,1,0/);
      const text = JSON.stringify({ report, csv, cells: sheets });
      for (const secret of [String(commit.intent.idempotencyKey), String(commit.intent.idempotencyKeyDigest)]) assert.equal(text.includes(secret), false);
    }
    assert.deepEqual(read().ledger, before.ledger);
    database.close();
    database = AuthorityDatabase.open({ path: f.path, busyTimeoutMs: 250, migrationOwner: "summary-delete-reopen" }, f.clock);
    assert.equal(read().totalRuns, 0);
    assert.deepEqual(read().ledger, before.ledger);
  } finally { database.close(); await f.dispose(); }
});

it("keeps deterministic cursor ties, day/status/workflow/system membership and canonical stale-action refusal", async () => {
  const f = await summaryFixture(profileFixtures.create);
  try {
    const ids = [id(8860), id(8861), id(8862), id(8863)];
    f.db.withAuthorityTransaction(() => ids.forEach((runId, n) => f.db.authority.runs.enqueue(RunRecordSchema.parse({ ...f.run,
      envelope: { ...f.run.envelope, runId, itemId: runId, enqueuedAt: n === 3 ? "2026-09-08T12:00:00.000Z" : NOW },
      lifecycle: { state: "queued" }, version: 1, claimGeneration: 0, createdAt: n === 3 ? "2026-09-08T12:00:00.000Z" : NOW, updatedAt: NOW }))));
    f.servedReader.list = () => { throw new Error("selected-page-read-history"); };
    const selected = f.projection.buildDashboardDayWire("2026-09-09");
    assert.deepEqual(selected.queueSurfaces.map(row => row.runId), ids.slice(0, 3));
    assert.equal(selected.monthCounts.find(day => day.day === "2026-09-08")?.count, 1);
    assert.equal(selected.workflowCounts.find(row => row.workflowId === "person-lookup")?.count, 3);
    assert.equal(selected.queueSurfaces.filter(row => row.status === "queued" && row.workflowId === "person-lookup"
      && row.resolvedInstances.some(instance => instance.system === "ucpath")).length, 3);
    assert.equal(selected.queueSurfaces.filter(row => row.resolvedInstances.some(instance => String(instance.system) === "unknown-system")).length, 0);
    let after: { localDay: string; runId: string } | undefined;
    const seen: string[] = [];
    do {
      const page = queryQueueSummaries(f.db, { workflow: "person-lookup", fromDay: "2026-09-09", toDay: "2026-09-09", status: "queued", limit: 1, ...(after === undefined ? {} : { after }) });
      seen.push(...page.items.map(row => row.runId)); after = page.next ?? undefined;
    } while (after !== undefined);
    assert.deepEqual(seen, ids.slice(0, 3));
    assert.deepEqual(queryQueueSummaries(f.db, { workflow: "other-workflow", limit: 1 }).items, []);
    const row = selected.queueSurfaces[0];
    assert.equal(f.reader.transition({ commandId: id(8865), runId: row.runId, expectedVersion: row.rowRevision,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW } }).state, "applied");
    const generation = f.db.getMeta().authorityGeneration;
    assert.deepEqual(f.reader.transition({ commandId: id(8866), runId: row.runId, expectedVersion: row.rowRevision,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW } }), { state: "refused", refusal: { reason: "conflict", currentVersion: row.rowRevision + 1 } });
    assert.equal(f.db.getMeta().authorityGeneration, generation);
    const refreshed = f.projection.buildDashboardDayWire("2026-09-09");
    assert.equal(refreshed.queueSurfaces.find(item => item.runId === row.runId)?.status, "cancelled");
    assert.equal(refreshed.statusCounts.find(item => item.status === "queued")?.count, 2);
  } finally { await f.dispose(); }
});
}

{

it("reads current heartbeats and publishes creation and presentation atomically",async ()=>{
  const f=await foundationFixture({ profileFixture: profileFixtures.create });try {
    testAdmittedWorker(f.db, f.clock, { path: f.path, workflow: "person-lookup", poolIndex: 2, browserSystems: workflowProjections(personLookupDescriptor).systems });
    const before=f.db.readRunSummaries();
    if(f.run.lifecycle.state!=="running")throw new Error("fixture-state");
    const renewed=f.db.authority.runs.renewClaim({runId:f.run.envelope.runId,claim:{workerId:f.run.lifecycle.workerId,claimGeneration:f.run.claimGeneration},now:"2026-09-09T12:00:01.000Z"});
    assert.equal(renewed.state,"renewed");assert.deepEqual(f.db.readRunSummaries(),before.map(row=>({...row,
      sourceGeneration:row.sourceGeneration+1,updatedAt:"2026-09-09T12:00:01.000Z",
      lifecycle:{...row.lifecycle,heartbeatAt:"2026-09-09T12:00:01.000Z"}})));
    f.db.withAuthorityTransaction(()=>{
      assert.throws(()=>f.db.withAuthorityTransaction(()=>{f.createRun(id(2001));throw new Error("nested");}),/nested/);
      f.createRun(id(2002));
    });
    assert.equal(f.db.readRunSummaries().length,2);
    assert.equal(f.db.authority.runs.get(id(2001)),undefined);
    const current=f.db.authority.runs.get(f.run.envelope.runId);assert.ok(current);
    const changed=f.db.authority.runs.updatePresentation({runId:current.envelope.runId,expectedVersion:current.version,displayName:"Synthetic renamed",now:NOW});
    assert.equal(changed.state,"applied");assert.equal(f.db.readRunSummaries().find(row=>row.runId===current.envelope.runId)?.title,"Synthetic renamed");
    const stable=f.db.readRunSummaries();
    assert.throws(()=>f.db.withAuthorityTransaction(()=>{f.db.authority.runs.updatePresentation({runId:current.envelope.runId,expectedVersion:current.version+1,displayName:"Rolled back",now:NOW});throw new Error("outer");}),/outer/);
    assert.deepEqual(f.db.readRunSummaries(),stable);
  }finally{await f.dispose();}
});
it("maintains parent rollups and dependencies while batch grouping stays a bounded current relation", async () => {
  const world = createRunExecutorTestWorld(profileFixtures.create);
  try {
    const workflows = { root: childContinuationRoot, modules: childContinuationModules };
    const h = await world.executorHarness({ descriptor: workflows.root.descriptor, stores: childExecutionStores });
    const { database, clock, path, stateRoot } = h.authority;
    const patch = { "actor.label": { set: "Synthetic operator" } } as const;
    assert.equal(executeSettingsCommand({ authority: database, clock, ids: { uuid: randomUUID },
      settings: createSettingsApplicationExecutor(value => resolveConfigWithProvenance(value, hostConfigFacts({}), clock), createCredentialStore({ stateRoot })) },
    { commandId: randomUUID(), family: "settings", type: "apply-settings", source: "settings-surface", requestedBy: "local-operator",
      requestedAt: clock.now().toISOString(), target: { expectedRevision: 1 },
      payload: { settingsSchemaHash: SETTINGS_SCHEMA_HASH, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch } }).state, "applied");
    const execution = canonicalChildExecution(h.deps, database, path, id => workflows.modules.find(module => module.descriptor.id === id)?.descriptor);
    const parent = execution.start(workflows.root.descriptor, { emplId: "10800000", text: "summary relations", mode: "ok" }, { dryRun: false });
    assert.ok(parent.sessionId);
    const batch = database.authority.runSessions.get(parent.sessionId); assert.ok(batch);
    assert.equal((await execution.step(parent, world.SIGNAL)).outcome.state, "yielded-delegation");
    const children = database.authority.runs.listChildren(parent.envelope.runId);
    const [child, sibling] = children;
    assert.ok(child && sibling && children.length === 2);
    const childIds = children.map(run => run.envelope.runId);
    const row = () => database.readRunSummaries().find(row => row.runId === parent.envelope.runId);
    assert.deepEqual(row()?.children, childIds.map(runId => ({ runId, state: "queued", outcome: null })));
    assert.deepEqual(row()?.dependencyRunIds.toSorted(), childIds.toSorted());
    assert.equal(execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "cancel", source: "dashboard", requestedBy: "local-operator",
      requestedAt: clock.now().toISOString(), target: { runId: child.envelope.runId, expectedVersion: child.version } }).state, "applied");
    assert.deepEqual(row()?.children, [
      { runId: child.envelope.runId, state: "terminal", outcome: "cancelled" },
      { runId: sibling.envelope.runId, state: "queued", outcome: null },
    ]);
    const query = () => queryQueueSummaries(database, { limit: 10, sessionId: batch.sessionId, topLevel: true });
    assert.equal(query().items.length, 1); assert.equal(query().items[0].session?.groupInQueue, false);
    database.authority.runSessions.setGrouping(batch.sessionId, batch.version, true);
    assert.equal(query().items[0].session?.groupInQueue, true);
    const to = clock.todayLocal();
    const start = new Date(`${to}T00:00:00Z`);
    start.setUTCDate(start.getUTCDate() - 29);
    const from = start.toISOString().slice(0, 10);
    const readPopulation = async () => {
      const app: DashboardApp = new Hono();
      registerActivityRoutes(app, composeActivity({ database, clock, descriptors: { resolve: () => undefined },
        ledger: createTransactionHistory(database.authority) }));
      const response = await app.request(`/api/v1/reports/activity/population?from=${from}&to=${to}`);
      assert.equal(response.status, 200);
      const { report, population } = ActivityPopulationSelectionSchema.parse(await response.json());
      assert.equal(report.totalRuns, 1);
      assert.equal(report.terminalRuns, 0);
      assert.deepEqual(population.map(run => run.runId), [parent.envelope.runId]);
    };
    let groupProofs = 0;
    const createMemo = delegationAuthority.newDelegationAuthenticationMemo;
    const observeProofs = vi.spyOn(delegationAuthority, "newDelegationAuthenticationMemo").mockImplementation(() => {
      const memo = createMemo();
      const retainProof = memo.groups.set.bind(memo.groups);
      memo.groups.set = (id, proof) => {
        groupProofs += 1;
        return retainProof(id, proof);
      };
      return memo;
    });
    const waitState = vi.spyOn(delegationAuthority, "readDelegationWaitState");
    const sharedSummaries = vi.spyOn(database, "queryRunSummaries").mockImplementation(() => { throw new Error("activity-used-shared-run-summaries"); });
    const waitedOn = () => waitState.mock.calls.map(([, run]) => typeof run === "string" ? run : run.envelope.runId).toSorted();
    try {
      await readPopulation();
      assert.equal(groupProofs, 1);
      assert.deepEqual(waitedOn(), [parent.envelope.runId]);
      assert.equal(sharedSummaries.mock.calls.length, 0);
    } finally {
      sharedSummaries.mockRestore();
      waitState.mockRestore();
      observeProofs.mockRestore();
    }
  } finally { await world.cleanup(); }
});

it("consumes relevant timeline cursors transactionally and exact replay does not rewrite",async ()=>{
  const f=await foundationFixture({ profileFixture: profileFixtures.create });try{
    const run=f.run,envelope=run.envelope;
    const event={schemaVersion:1,eventId:id(5100),workflow:envelope.workflow,scope:{kind:"run",runId:envelope.runId},occurredAt:envelope.enqueuedAt,recordedAt:NOW,retentionDate:"2026-09-09",source:{kind:"native"},payload:{kind:"span",event:{t:"run.queued",kind:"run",pid:1,ts:envelope.enqueuedAt,workflow:envelope.workflow,runId:envelope.runId,attempt:envelope.attempt,traceId:envelope.traceId,spanPath:envelope.traceId,itemId:envelope.itemId,shape:envelope.shape,priority:envelope.priority,dryRun:envelope.dryRun,actorId:"local-operator",title:"Timeline title",descriptorVersion:envelope.descriptorVersion,contractFingerprint:envelope.contractFingerprint,resolvedInstance:envelope.resolvedInstance,configFingerprint:envelope.configFingerprint,configSnapshotId:envelope.configSnapshotId}}};
    f.db.authority.timelineEvents.append(event);
    const before=f.db.readRunSummaries();assert.equal(before[0].title,"Timeline title");assert.ok(before[0].sourceCursor>0);
    f.db.authority.timelineEvents.append(event);assert.deepEqual(f.db.readRunSummaries(),before);
    const claimed={t:"run.claimed",pid:1,ts:envelope.enqueuedAt,workflow:envelope.workflow,runId:envelope.runId,attempt:envelope.attempt,traceId:envelope.traceId,spanPath:envelope.traceId,workerId:run.lifecycle.state==="running"?run.lifecycle.workerId:"invalid"};
    assert.throws(()=>f.db.withAuthorityTransaction(()=>{f.db.authority.timelineEvents.append({...event,eventId:id(5101),payload:{kind:"span",event:claimed}});throw new Error("timeline-rollback");}),/timeline-rollback/);
    assert.deepEqual(f.db.readRunSummaries(),before);
  }finally{await f.dispose();}
});
it("updates receipt facts exactly once and cancellation filtering uses the same current snapshot",async ()=>{
  const f=await foundationFixture({ profileFixture: profileFixtures.create });try{
    const run=f.run;
    const failed = failure_m3();
    assert.equal(terminalizeFixtureFailure(f,run,failed).state,"applied");
    const receipt={...receiptWithWarningsOf({seed:640,summaries:["Synthetic warning"]}),runId:run.envelope.runId,traceId:run.envelope.traceId,attempt:run.envelope.attempt,workflowId:run.envelope.workflow,descriptorFingerprint:run.envelope.contractFingerprint,configFingerprint:run.envelope.configFingerprint,result:"failed",failure:{state:"present",value:failed.failureId}};
    f.db.authority.evidenceReceipts.insert(receipt);
    assert.equal(f.db.readRunSummaries()[0].warningCount,1);
    const before=f.db.readRunSummaries();f.db.authority.evidenceReceipts.insert(receipt);assert.deepEqual(f.db.readRunSummaries(),before);
    const active=f.createRun(id(641));
    const changed=f.db.authority.runs.requestCancellation({runId:active.envelope.runId,expectedVersion:active.version,now:NOW});assert.equal(changed.state,"applied");
    assert.equal(queryQueueSummaries(f.db,{limit:10,status:"running"}).items.length,0);
    const cancelling=queryQueueSummaries(f.db,{limit:10,status:"cancelling"});assert.equal(cancelling.items.length,1);assert.equal(cancelling.items[0].status,"cancelling");
  }finally{await f.dispose();}
});
}

{

it("pages stable ties over real summary partitions, without whole-source reads",async ()=>{
  const f=await foundationFixture({ profileFixture: profileFixtures.create });try {
    f.db.withAuthorityTransaction(()=>{for(let n=0;n<12;n++)f.db.authority.runs.enqueue(RunRecordSchema.parse({...f.run,
      envelope:{...f.run.envelope,runId:id(3000+n),itemId:id(3000+n)},lifecycle:{state:"queued"},version:1,claimGeneration:0}));});
    f.db.readRunSummaries=()=>{throw new Error("whole-reader-forbidden");};
    const seen:string[]=[];let after:{localDay:string;runId:string}|undefined;
    do{const page=queryQueueSummaries(f.db,{limit:3,...(after===undefined?{}:{after})});seen.push(...page.items.map(row=>row.runId));after=page.next??undefined;}while(after!==undefined);
    assert.equal(seen.length,13);assert.equal(new Set(seen).size,13);assert.deepEqual(seen,[...seen].sort());
    assert.throws(()=>queryQueueSummaries(f.db,{limit:3,fromDay:"2026-09-10",toDay:"2026-09-09"}),/range-invalid/);
    const raw=new DatabaseSync(f.path,{readOnly:true});try{
      const plan=raw.prepare("EXPLAIN QUERY PLAN SELECT * FROM runs INDEXED BY runs_day_idx WHERE workflow=? AND local_day>=? AND local_day<=? AND state=? ORDER BY local_day,id LIMIT ?").all("person-lookup","2026-09-09","2026-09-09","queued",4);
      assert.match(JSON.stringify(plan),/USING INDEX/);
      assert.doesNotMatch(JSON.stringify(plan),/SCAN runs/);
      assert.deepEqual(plan.map(row=>row.detail),[
        "SEARCH runs USING INDEX runs_day_idx (local_day>? AND local_day<?)",
        "USE TEMP B-TREE FOR LAST TERM OF ORDER BY",
      ]);
    }finally{raw.close();}
  }finally{await f.dispose();}
});

it("agrees with independent expected totals and the retained Activity projector on identical live authority",async ()=>{
  const f=await foundationFixture({ profileFixture: profileFixtures.create }),world=await makeWorld({ profileFixture: profileFixtures.create });try{
    for(let n=0;n<4;n++)f.db.authority.runs.enqueue(RunRecordSchema.parse({...f.run,
      envelope:{...f.run.envelope,runId:id(3100+n),itemId:id(3100+n),enqueuedAt:n===3?"2025-01-01T12:00:00.000Z":NOW},
      lifecycle:{state:"queued"},version:1,claimGeneration:0,createdAt:n===3?"2025-01-01T12:00:00.000Z":NOW}));
    const terminal=f.db.authority.runs.get(id(3100));assert.ok(terminal);
    f.db.authority.runs.transition({runId:terminal.envelope.runId,expectedVersion:terminal.version,lifecycle:{state:"terminal",outcome:"cancelled",endedAt:"2026-09-09T12:00:05.000Z"},now:"2026-09-09T12:00:05.000Z"});

    for(const row of f.db.readRunSummaries()) {const run=f.db.authority.runs.get(row.runId);assert.ok(run);world.authority.put(run);}
    const expected=world.projection.buildActivityReportWire("2026-09-09","2026-09-09");
    const actual=queryActivitySummaries(f.db,{from:"2026-09-09",to:"2026-09-09",generatedAt:expected.generatedAt},{descriptors:{resolve:()=>undefined},ledger:{foldActivityRange:()=>expected.ledger}});
    assert.equal(actual.totalRuns,3);assert.equal(actual.terminalRuns,1);assert.equal(actual.durations.totalMs,5000);
    const {volume}=actual;
    assert.deepEqual(actual,expected);
    assert.ok(volume);
    assert.equal(volume.state,"complete");assert.equal(volume.coveredRuns,3);
    assert.equal(volume.buckets.reduce((sum,bucket)=>sum+bucket.runs,0),actual.totalRuns);
  }finally{await world.dispose();await f.dispose();}
});

it("bins the enqueue instant and refuses a timezone mismatch before an indexed day bound can hide a run",async ()=>{
  const f=await foundationFixture({ profileFixture: profileFixtures.create });try{
    const enqueuedAt="2026-09-09T07:20:00.000Z";
    const queued=RunRecordSchema.parse({...f.run,
      envelope:{...f.run.envelope,runId:id(3200),itemId:id(3200),enqueuedAt},
      lifecycle:{state:"queued"},version:1,claimGeneration:0,createdAt:enqueuedAt,updatedAt:enqueuedAt});
    f.db.authority.runs.enqueue(queued);
    const claimTime="2026-09-09T08:20:00.000Z";
    const { workerId }=testAdmittedWorker(f.db,f.clock,{path:f.path,workflow:"person-lookup",poolIndex:2,browserSystems:["ucpath","crm"]});
    const claim=f.db.authority.runs.claimNext({workflow:"person-lookup",workerId,now:claimTime});
    assert.equal(claim.state,"claimed");

    const day=activityDatePartAtInstant(enqueuedAt,PACIFIC_TIME_ZONE);
    const report=queryActivitySummaries(f.db,{from:day,to:day,generatedAt:NOW},{descriptors:{resolve:()=>undefined},ledger:{foldActivityRange:()=>({systems:[]})}});
    const enqueueBucket=report.volume?.buckets.find(bucket=>Date.parse(bucket.start)<=Date.parse(enqueuedAt)&&Date.parse(enqueuedAt)<Date.parse(bucket.endExclusive));
    assert.equal(enqueueBucket?.runs,1);
    const claimBucket=report.volume?.buckets.find(bucket=>Date.parse(bucket.start)<=Date.parse(claimTime)&&Date.parse(claimTime)<Date.parse(bucket.endExclusive));
    assert.equal(claimBucket?.runs,0);
    assert.equal(report.volume?.coveredRuns,report.totalRuns);
    const mismatchTimeZone=activityDatePartAtInstant(enqueuedAt,"Etc/GMT+12")!==day?"Etc/GMT+12":"Pacific/Kiritimati";
    const mismatchDay=activityDatePartAtInstant(enqueuedAt,mismatchTimeZone);
    assert.notEqual(mismatchDay,day);
    assert.throws(()=>visitActivitySummaryRange(f.db,mismatchDay,mismatchDay,mismatchTimeZone,()=>undefined),
    /activity-summary-local-day-time-zone-mismatch/u);
  }finally{await f.dispose();}
});

it("puts the summary day and Analytics buckets on the Pacific day when the machine zone is not Pacific",async ()=>{
  const f=await foundationFixture({ profileFixture: profileFixtures.create }),prior=process.env.TZ;try{
    process.env.TZ="UTC";
    const enqueuedAt="2026-09-09T03:00:00.000Z";
    f.db.authority.runs.enqueue(RunRecordSchema.parse({...f.run,
      envelope:{...f.run.envelope,runId:id(3250),itemId:id(3250),enqueuedAt},
      lifecycle:{state:"queued"},version:1,claimGeneration:0,createdAt:enqueuedAt,updatedAt:enqueuedAt}));
    assert.equal(f.db.readRunSummaries().find(row=>row.runId===id(3250))?.localDay,"2026-09-08");
    const report=queryActivitySummaries(f.db,{from:"2026-09-08",to:"2026-09-08",generatedAt:NOW},
      {descriptors:{resolve:()=>undefined},ledger:{foldActivityRange:()=>({systems:[]})}});
    assert.equal(report.totalRuns,1);
    assert.deepEqual(report.days.map(day=>day.day),["2026-09-08"]);
    assert.equal(report.volume?.timeZone,"America/Los_Angeles");
    assert.equal(report.volume?.interval.start,"2026-09-08T00:00:00.000-07:00");
    assert.equal(report.volume?.buckets.find(bucket=>bucket.start==="2026-09-08T20:00:00.000-07:00")?.runs,1);
  }finally{if(prior===undefined)delete process.env.TZ;else process.env.TZ=prior;await f.dispose();}
});

it("folds real summary rows into inclusive DST-day boundaries, distinct repeated hours, and known-zero days",async ()=>{
  const f=await foundationFixture({ profileFixture: profileFixtures.create });try{
    const enqueuedAt=[
      "2026-03-08T07:59:59.000Z",
      "2026-03-08T08:00:00.000Z",
      "2026-03-08T08:30:00.000Z",
      "2026-03-08T09:30:00.000Z",
      "2026-03-08T10:30:00.000Z",
      "2026-03-09T07:00:00.000Z",
      "2026-11-01T07:00:00.000Z",
      "2026-11-01T08:30:00.000Z",
      "2026-11-01T09:30:00.000Z",
      "2026-11-01T10:30:00.000Z",
      "2026-11-02T08:00:00.000Z",
    ];
    for(const [index,at] of enqueuedAt.entries()) {
      const queued=RunRecordSchema.parse({...f.run,
        envelope:{...f.run.envelope,runId:id(3300+index),itemId:id(3300+index),enqueuedAt:at},
        lifecycle:{state:"queued"},version:1,claimGeneration:0,createdAt:at,updatedAt:at});
      f.db.authority.runs.enqueue(queued);
    }

    const read=(day:string)=>queryActivitySummaries(f.db,{from:day,to:day,generatedAt:NOW},
      {descriptors:{resolve:()=>undefined},ledger:{foldActivityRange:()=>({systems:[]})}});

    const spring=read("2026-03-08");
    assert.equal(spring.totalRuns,4);
    assert.equal(spring.volume?.granularity,"hourly");
    assert.equal(spring.volume?.buckets.length,23);
    assert.equal(spring.volume?.coveredRuns,spring.totalRuns);
    assert.equal(spring.volume?.buckets.find(bucket=>bucket.start==="2026-03-08T00:00:00.000-08:00")?.runs,2);
    assert.equal(spring.volume?.buckets.find(bucket=>bucket.start==="2026-03-08T01:00:00.000-08:00")?.runs,1);
    assert.equal(spring.volume?.buckets.find(bucket=>bucket.start==="2026-03-08T03:00:00.000-07:00")?.runs,1);
    assert.ok(!spring.volume?.buckets.some(bucket=>bucket.start.startsWith("2026-03-08T02:")));

    const fall=read("2026-11-01");
    const repeated=fall.volume?.buckets.filter(bucket=>bucket.start.startsWith("2026-11-01T01:00:00"))??[];
    assert.equal(fall.totalRuns,4);
    assert.equal(fall.volume?.buckets.length,25);
    assert.equal(fall.volume?.coveredRuns,fall.totalRuns);
    assert.deepEqual(repeated.map(bucket=>[bucket.start,bucket.runs]),[
      ["2026-11-01T01:00:00.000-07:00",1],
      ["2026-11-01T01:00:00.000-08:00",1],
    ]);

    const nextDay=read("2026-03-09");
    assert.equal(nextDay.totalRuns,1);
    assert.equal(nextDay.volume?.buckets.find(bucket=>bucket.start==="2026-03-09T00:00:00.000-07:00")?.runs,1);

    const knownZero=read("2026-03-10");
    assert.equal(knownZero.totalRuns,0);
    assert.equal(knownZero.volume?.state,"complete");
    assert.equal(knownZero.volume?.coveredRuns,0);
    assert.ok(knownZero.volume?.buckets.every(bucket=>bucket.runs===0));
  }finally{await f.dispose();}
});

it("keeps the minimum supported date inside its indexed candidate range",async ()=>{
  const f=await foundationFixture({ profileFixture: profileFixtures.create });try{
    const report=queryActivitySummaries(f.db,{from:"0000-02-29",to:"0000-02-29",generatedAt:NOW},
      {descriptors:{resolve:()=>undefined},ledger:{foldActivityRange:()=>({systems:[]})}});
    assert.equal(report.totalRuns,0);
    assert.equal(report.volume?.interval.start,"0000-02-29T07:52:58.000Z");
    assert.equal(report.volume?.interval.endExclusive,"0000-03-01T07:52:58.000Z");
  }finally{await f.dispose();}
});
}

{

const semanticRows=(rows:ReturnType<AuthorityDatabase["readRunSummaries"]>)=>rows.map(({sourceGeneration,...row})=>{void sourceGeneration;return row;});

describe("native summary snapshots and transaction hooks", () => {
  it("derives new runs atomically and rolls failed mutations back", async () => {
    const fixture = await foundationFixture({ profileFixture: profileFixtures.create });
    try {
      testAdmittedWorker(fixture.db, fixture.clock, { path: fixture.path, workflow: "person-lookup", poolIndex: 2, browserSystems: workflowProjections(personLookupDescriptor).systems });
      assert.equal(fixture.db.readRunSummaries().length,1);
      const before = fixture.db.readRunSummaries();
      const generation=fixture.db.getMeta().authorityGeneration;
      assert.throws(() => fixture.db.withAuthorityTransaction(() => {
        fixture.createRun(id(601));
        throw new Error("injected-lifecycle-rollback");
      }), /injected-lifecycle-rollback/u);
      assert.deepEqual(fixture.db.readRunSummaries(), before);
      assert.equal(fixture.db.getMeta().authorityGeneration,generation);
      fixture.createRun(id(602));
      const after = fixture.db.readRunSummaries();
      assert.equal(after.length, 2);
      assert.deepEqual(semanticRows(after.filter(row=>row.runId===before[0].runId)),semanticRows(before));
      assert.ok(after.every(row=>row.sourceGeneration===fixture.db.getMeta().authorityGeneration));
      assert.ok(after.every(row=>row.person.state==="unavailable"));
      assert.equal(fixture.db.authority.workerSlots.list("person-lookup").length,2);
    } finally { await fixture.dispose(); }
  });

  it("notices resolution annotations without replacing immutable UNKNOWN failure evidence", async () => {
    const f = await foundationFixture({ profileFixture: profileFixtures.create });
    try {
      const record = failure_m3();terminalizeFixtureFailure(f,f.run,record);
      const before=f.db.authority.failures.get(record.failureId);
      assert.ok(before);
      const beforeSummary=f.db.readRunSummaries()[0];assert.ok(beforeSummary);
      f.db.authority.failureResolution.update({ runId:record.runId,failureId:record.failureId,expectedVersion:1,
        resolution:{status:"resolved",version:2,by:"local-operator",at:NOW} });
      const afterSummary=f.db.readRunSummaries()[0];assert.ok(afterSummary);
      assert.equal(afterSummary.resolution?.status,"resolved");
      assert.notEqual(afterSummary.sourceDigest,beforeSummary.sourceDigest);
      assert.deepEqual(f.db.authority.failures.get(record.failureId),before);
      assert.equal(before.writeState,"unknown");
    } finally { await f.dispose(); }
  });
});

it("reads a consistent admitted snapshot across an independent writer and refuses corrupt run mirrors after restart",async ()=>{
  const f=await foundationFixture({ profileFixture: profileFixtures.create });let peer:AuthorityDatabase|undefined;
  try{
    peer=AuthorityDatabase.open({path:f.path,busyTimeoutMs:500,migrationOwner:"summary-peer"},f.clock);
    const before=f.db.readRunSummaries();
    f.db.withAuthorityReadSnapshot(()=>{
      assert.deepEqual(f.db.readRunSummaries(),before);
      peer?.authority.runs.updatePresentation({runId:f.run.envelope.runId,expectedVersion:f.run.version,displayName:"Concurrent title",now:NOW});
      assert.deepEqual(f.db.readRunSummaries(),before);
    });
    assert.equal(f.db.readRunSummaries()[0].title,"Concurrent title");
    assert.ok(f.db.readRunSummaries()[0].sourceGeneration>before[0].sourceGeneration);
    peer.close();peer=undefined;
    const original = f.db.authority.runs.get(f.run.envelope.runId); assert.ok(original);
    {
      using raw = new DatabaseSync(f.path);
      using _restore = { [Symbol.dispose]() { raw.prepare("UPDATE runs SET version=? WHERE id=?").run(original.version, original.envelope.runId); } };
      raw.prepare("UPDATE runs SET version=version+1 WHERE id=?").run(f.run.envelope.runId);
      assert.throws(()=>AuthorityDatabase.open({path:f.path,busyTimeoutMs:500,migrationOwner:"summary-restart"},f.clock),/run row version does not match its whole-record JSON/u);
    }
  }finally{peer?.close();await f.dispose();}
});

it("keeps unrelated source facts unchanged, rolls nested mutations back and pages through the real query port",async ()=>{
  const f=await foundationFixture({ profileFixture: profileFixtures.create });
  try {
    testAdmittedWorker(f.db, f.clock, { path: f.path, workflow: "person-lookup", poolIndex: 2, browserSystems: workflowProjections(personLookupDescriptor).systems });
    const before=f.db.readRunSummaries(),pool=f.db.authority.workerPools.get("person-lookup");assert.ok(pool);
    const beforeGeneration=f.db.getMeta().authorityGeneration;
    const planned=f.db.authority.workerPools.plan({workflow:"person-lookup",expectedVersion:pool.version,desiredWorkers:pool.desiredWorkers,requestedBy:"local-operator",now:NOW});
    assert.equal(planned.state,"applied");
    const afterPlan=f.db.readRunSummaries(),afterGeneration=f.db.getMeta().authorityGeneration;
    assert.ok(afterGeneration>beforeGeneration);
    assert.ok(afterPlan.every(row=>row.sourceGeneration===afterGeneration));
    assert.deepEqual(semanticRows(afterPlan),semanticRows(before));
    f.db.withAuthorityTransaction(()=>{
      assert.throws(()=>f.db.withAuthorityTransaction(()=>{f.createRun(id(810));throw new Error("savepoint-rollback");}),/savepoint-rollback/u);
      f.createRun(id(811));
    });
    assert.equal(f.db.authority.runs.get(id(810)),undefined);
    assert.deepEqual(semanticRows(f.db.readRunSummaries().filter(row=>row.runId===before[0].runId)),semanticRows(before));
    const read=f.db.readRunSummaries.bind(f.db);f.db.readRunSummaries=()=>{throw new Error("whole-reader-forbidden");};
    try {
      const query = { workflow: "person-lookup", limit: 1 };
      const first=f.db.queryRunSummaries(query);
      assert.equal(first.items.length,1);assert.ok(first.next);
      const nextQuery = { ...query, after: first.next };
      const second=f.db.queryRunSummaries(nextQuery);
      assert.equal(second.items.length,1);assert.equal(second.next,null);
      assert.notEqual(first.items[0].runId,second.items[0].runId);
      const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
      try {
        assert.deepEqual(f.db.queryRunSummaries(query), first);
        assert.deepEqual(f.db.queryRunSummaries(nextQuery), second);
        assert.ok(prepare.mock.calls.every(([sql]) => !sql.includes("runs_workflow_day_idx")));
      } finally { prepare.mockRestore(); }
      assert.deepEqual(f.db.summaryWorkflows(),["person-lookup"]);
    }finally{f.db.readRunSummaries=read;}
  }finally{await f.dispose();}
});
}
