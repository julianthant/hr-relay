import * as queuedSpans from "../../../../src/backend/runs/commands/run-queued-span.js";
import { unusedWorkerPool } from "../../../support/helpers/backend/unused-worker-pool.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { AuthoritySourceClosureUnprovedError } from "../../../../src/backend/storage/source-closure.js";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach,describe,it,vi } from "vitest";
import { createBoundProfileFixture, boundProfileCredentials } from "../../../support/helpers/admission-fixture.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { initialSettingsFileRecord } from "../../../../src/models/config/settings.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { doctorAuthorityStorage } from "../../../../src/backend/storage/sqlite/storage-doctor.js";
import { createCommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import { createStartPlanService } from "../../../../src/backend/runs/commands/start-plan-service.js";
import { RunRecordService,requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { OfflineSpanRootRepairService } from "../../../../src/backend/runs/recovery/span-root-repair.js";
import { admitFixtureSlot } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { openLogDatabases } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { timelineEventFromRow } from "../../../../src/backend/storage/sqlite/timeline-repository.js";
import { bindFixtureLogQueue } from "../../../support/helpers/storage/captured-logs.js";
import { SpanEventWireSchema } from "../../../../src/models/events/span-wire.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { StartPlanRecordSchema,derivePlannedInputFingerprint } from "../../../../src/models/run/start-plan.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { fixtureDescriptor } from "../../../support/fixtures/descriptor-fixtures.js";
import { NO_INTAKE_PROJECTIONS,UNSTORED_CONFIG_IDENTITY,UNWIRED_INTAKE_PARSER } from "../../../support/fixtures/intake-kernel-seams.js";
import { appliedRunIds } from "../../../support/fixtures/operator-command-fixtures.js";
import {
NOW,
UUID_1,
CONFIG_SNAPSHOT,
} from "../../../support/fixtures/phase1c-contract-fixtures.js";
import {
QUEUED_RUN,
sequentialIdFactory,
} from "../../../support/fixtures/phase1f-run-fixtures.js";
import { writeFixtureParallelDescriptor } from "../../../support/fixtures/write-sequencer-descriptors.js";
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function fixture(ambiguous=false) {
  const descriptor=ambiguous?writeFixtureParallelDescriptor:fixtureDescriptor;
  const profile = await createBoundProfileFixture();
  cleanups.push(async () => { await profile.close(); });
  const repoRoot = profile.workspace, stateRoot = profile.stateRoot, authorityPath = profile.path;
  const processLockRoot = join(repoRoot, rebuildRuntimeIsolation.processLockRoot);
  const clock = manualClock(new Date(NOW));
  const database = AuthorityDatabase.open(profile.admission, {
    path: authorityPath,
    busyTimeoutMs: 500,
    migrationOwner: "span-root-repair-test",
  }, { clock, credentials: boundProfileCredentials(profile.admission) });
  bindFixtureLogQueue(database);
  cleanups.push(() => { database.close(); });
  const resolved = resolveConfigWithProvenance(initialSettingsFileRecord().settings, { primaryDisplay: null }, clock, profile.admission);
  database.authority.runtimeConfig.initialize({ ...CONFIG_SNAPSHOT, config: resolved.config, fingerprint: resolved.fingerprint,
    provenance: resolved.provenance, capturedAt: clock.now().toISOString() });
  const ids=sequentialIdFactory("c"),active=database.authority.runtimeConfig.get();assert.ok(active);
  const descriptors={resolve:(workflow:string)=>workflow===descriptor.id?descriptor:undefined};
  const lifecycle=new RunRecordService({database,clock,ids:sequentialIdFactory("a"),publishQueued:()=>undefined});
  const unused=()=>{throw new Error("unrequested runtime effect");};
  const kernel=createCommandKernel({authority:database,lifecycle,clock,ids,appVersion:"0.1.0",descriptors,
    writeResolution:{recheck:unused,resolveAbsent:unused},configIdentity:UNSTORED_CONFIG_IDENTITY,intakeParser:UNWIRED_INTAKE_PARSER,intakeProjections:NO_INTAKE_PROJECTIONS,
    workerRuntime:{pool:unusedWorkerPool(unused)}});
  const planner=createStartPlanService({authority:database,authorityRead:database,descriptors,clock,ids:sequentialIdFactory("b"),
    planTtlMs:600000,configFingerprint:active.configFingerprint,configSnapshotId:active.configSnapshotId,plannedBy:"local-operator"});
  let plan=planner.plan({workflowId:descriptor.id,submissions:ambiguous?[{eid:"10812345"}]:[{eid:"10812345",mode:"write"}],dryRun:true,selectedStepKeys:descriptor.timeline.map(step=>step.key)});
  if(ambiguous) {
    const original=database.authority.startPlans.get(plan.startPlanId);assert.ok(original && original.planned[0]);
    const planned=[original.planned[0],original.planned[0]],inputFingerprint=derivePlannedInputFingerprint(planned,
      original.ingressSchemaHash,original.canonicalInputSchemaHash,original);
    const admitted=StartPlanRecordSchema.parse({...original,startPlanId:ids.uuid(),planned,inputFingerprint});
    assert.equal(database.authority.startPlans.create(admitted).state,"inserted");
    plan={...plan,startPlanId:admitted.startPlanId,planned:[...plan.planned,...plan.planned],fingerprints:{...plan.fingerprints,inputFingerprint:FingerprintSchema.parse(inputFingerprint)}};
  }
  const result=kernel.execute({commandId:UUID_1,requestedAt:NOW,requestedBy:"local-operator",source:"dashboard",family:"start",type:"start-run",
    target:{workflowId:descriptor.id,startPlanId:plan.startPlanId,expectedVersion:plan.expectedVersion},payload:plan.fingerprints});
  const runIds=appliedRunIds(result);assert.equal(runIds.length,ambiguous?2:1);
  const created=database.authority.runs.get(runIds[0]);assert.ok(created);
  const slot=database.withAuthorityTransaction(repositories=>admitFixtureSlot(repositories,descriptor.id,1,NOW));
  const run=requireLifecycleApplied(lifecycle.claimNext({commandId:ids.uuid(),workflow:descriptor.id,workerId:slot.workerId,
    runtimeConfig:{
    generation:active.generation,settingsRevision:active.settingsRevision,settingsFingerprint:active.settingsFingerprint,configFingerprint:active.configFingerprint}}));
  database.close();
  const issueOperation = () => profile.admission.machine.acquireOfflineMaintenance();
  let operation: ReturnType<typeof issueOperation> | undefined;
  const service = new OfflineSpanRootRepairService(profileBrowserClosure, profile.admission,{
    stateRoot,
    authorityPath,
    processLockRoot,
    busyTimeoutMs: 500,
  }, { clock });
  return { repoRoot, stateRoot, authorityPath, processLockRoot, clock, run, plan, service, get operation() { return operation ??= issueOperation(); },issueOperation,admission:profile.admission };
}

describe("offline missing run.queued recovery", () => {
  it("binds stopped repair opening to the exact authority path and operation", async () => {
    const f = await fixture(), operation = f.operation;
    const stopped = f.admission.stopped.forStoppedMaintenance(operation);
    const options = { path: f.authorityPath, busyTimeoutMs: 500, migrationOwner: "repair-opening-test" };
    try {
      assert.throws(() => AuthorityDatabase.open(stopped, options, { clock: f.clock }), /profile-bound-authority-required/u);
      assert.throws(() => AuthorityDatabase.stopped.openStoppedSpanRootRepair({ admission: stopped, input: options, operation: { ...operation }, clock: f.clock }));
      assert.throws(() => AuthorityDatabase.stopped.openStoppedSpanRootRepair({ admission: stopped, input: { ...options,
        path: join(f.stateRoot, "other.db") }, operation, clock: f.clock }), /profile-span-root-repair-path-refused/u);
      assert.throws(() => AuthorityDatabase.stopped.openStoppedSpanRootRepair({ admission: stopped, input: { ...options,
        openMode: "storage-doctor-read-only-no-migrate" }, operation, clock: f.clock }), /profile-span-root-repair-path-refused/u);
      const database = AuthorityDatabase.stopped.openStoppedSpanRootRepair({ admission: stopped, input: options, operation, clock: f.clock });
      try { assert.equal(database.getMeta().profileId, f.admission.profileBinding.profileId); }
      finally { database.close(); }
      operation.release();
      assert.throws(() => AuthorityDatabase.stopped.openStoppedSpanRootRepair({ admission: stopped, input: options, operation, clock: f.clock }));
    } finally { stopped.release(); operation.release(); }
  });

  it("retains the exact stopped operation and database after an unproved close", async () => {
    const f = await fixture(), operation = f.operation;
    const open = AuthorityDatabase.stopped.openStoppedSpanRootRepair.bind(AuthorityDatabase);
    const failure = new Error("repair-database-close-unproved");
    let database: AuthorityDatabase | undefined, close: (() => void) | undefined;
    const opening = vi.spyOn(AuthorityDatabase.stopped, "openStoppedSpanRootRepair").mockImplementation((...args) => {
      database = open(...args);
      close = database.close.bind(database);
      database.close = () => { throw failure; };
      return database;
    });
    try {
      await assert.rejects(() => f.service.repair({ runId: f.run.envelope.runId }, operation), error => {
        assert.ok(error instanceof AuthoritySourceClosureUnprovedError);
        assert.ok(error.cause instanceof AuthoritySourceClosureUnprovedError);
        assert.deepEqual(error.cause.errors, [failure]);
        return true;
      });
      operation.assertHeld();
      f.admission.assertLive();
      f.admission.lifetime.assertHeld();
      assert.ok(database); assert.ok(close);
      database.close = close;
      database.close();
    } finally {
      opening.mockRestore();
      if (database !== undefined && close !== undefined) { database.close = close; database.close(); }
      operation.release();
    }
  });

  it("appends one authority-derived marked SQLite root without changing prior records", async () => {
    const f = await fixture();
    const read = () => {
      const db = AuthorityDatabase.open(f.admission, { path: f.authorityPath, busyTimeoutMs: 500, migrationOwner: "repair-verifier" }, { clock: f.clock });
      try { return db.authority.timelineEvents.page({}); } finally { db.close(); }
    };
    const before = read();
    const report = await f.service.repair({ runId: f.run.envelope.runId }, f.operation);
    assert.equal(report.state, "repaired");
    const after = read();
    assert.deepEqual(after.slice(0, before.length), before);
    assert.equal(after.length, before.length + 1);
    const payload = after.at(-1)?.payload;
    if (payload?.kind !== "span") throw new Error("missing repaired span");
    const appended = SpanEventWireSchema.parse(payload.event);
    if (appended.t !== "run.queued" || appended.repair?.kind !== "timeline-authority-reconstruction") {
      throw new Error("timeline root repair did not append its marked run.queued event");
    }
    assert.equal(appended.pid, process.pid);
    assert.equal(appended.repair.priorCursor, before.at(-1)?.cursor ?? 0);
    assert.equal(appended.title, "Run queued");
    assert.equal(appended.subtitle, undefined);
    const replay=await f.service.repair({ runId:f.run.envelope.runId }, f.issueOperation());
    assert.equal(replay.state,"already-repaired");assert.deepEqual(read(),after);

    const doctor = await doctorAuthorityStorage(f.admission, {
      stateRootTrustAnchor: f.repoRoot,
      stateRoot: f.stateRoot,
      authorityPath: f.authorityPath,
      backupDirectory: join(f.stateRoot, "backups", "authority"),
      busyTimeoutMs: 500,
    }, f.clock);
    assert.equal(doctor.spanAuthority.state, "reconciled");
  });

  it.each([false, true])("checks the original planned display on repeat repair, tampered %s", async tampered => {
    const f = await fixture();
    const original = queuedSpans.runQueuedSpanEvent;
    const writer = vi.spyOn(queuedSpans, "runQueuedSpanEvent").mockImplementationOnce(input => ({
      ...original(input), title: tampered ? "Wrong title" : input.title, ...(input.subtitle === undefined ? {} : { subtitle: input.subtitle }),
    }));
    try {
      assert.equal((await f.service.repair({ runId: f.run.envelope.runId }, f.operation)).state, "repaired");
    } finally {
      writer.mockRestore();
    }
    const replay = f.service.repair({ runId: f.run.envelope.runId }, f.issueOperation());
    if (tampered) await assert.rejects(replay, /already has 1 queue root/u);
    else assert.equal((await replay).state, "already-repaired");
  });

  it("replays a committed marked root after its timeline insertion fails", async () => {
    const blockerId = "0b7f3d2e-5c1a-4e8b-9f60-2a4d8c1e7b35";
    const f = await fixture();
    const logs = openLogDatabases(f.authorityPath, f.stateRoot);
    try { logs.reconcile(); } finally { logs.close(); }
    {
      assert.ok(existsSync(join(f.stateRoot, "timeline.db")));
      assert.ok(existsSync(join(f.stateRoot, "dashboard.db")));
      using timeline = new DatabaseSync(join(f.stateRoot, "timeline.db"));
      timeline.exec(`INSERT INTO timeline_events(cursor,id,occurred_at,recorded_at,retention_date,payload_json,kind,retention_class)
        SELECT cursor+1,'${blockerId}','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','2026-01-01','{}','note','ordinary'
        FROM log_position WHERE id=1`);
    }
    const readRoots = (path: string, table: "run_evidence" | "timeline_events") => {
      using db = new DatabaseSync(path, { readOnly: true });
      return db.prepare(`SELECT * FROM ${table} WHERE run_id=? AND kind='run.queued' ORDER BY cursor`)
        .all(f.run.envelope.runId).map(timelineEventFromRow).map(({ cursor: _cursor, ...record }) => record);
    };
    const timelinePath = join(f.stateRoot, "timeline.db");
    await assert.rejects(() => f.service.repair({ runId: f.run.envelope.runId }, f.operation), /log-database-row-collision/u);
    const marked = readRoots(f.authorityPath, "run_evidence");
    assert.equal(marked.length, 1);
    const root = marked[0];
    assert.ok(root);
    assert.equal(root.payload.kind, "span");
    if (root.payload.kind !== "span" || root.payload.event.t !== "run.queued") throw new Error("marked root required");
    assert.equal(root.payload.event.repair?.kind, "timeline-authority-reconstruction");
    assert.deepEqual(readRoots(timelinePath, "timeline_events"), []);
    {
      using timeline = new DatabaseSync(timelinePath);
      timeline.prepare("DELETE FROM timeline_events WHERE id=?").run(blockerId);
    }
    const replay = await f.service.repair({ runId: f.run.envelope.runId }, f.issueOperation());
    assert.equal(replay.state, "already-repaired");
    assert.equal(replay.eventId, root.eventId);
    assert.deepEqual(readRoots(f.authorityPath, "run_evidence"), marked);
    assert.deepEqual(readRoots(timelinePath, "timeline_events"), marked);
  });

  it("refuses multiple exact admitted candidates without publishing a root",async()=>{
    const f=await fixture(true);
    const database=AuthorityDatabase.open(f.admission,{path:f.authorityPath,busyTimeoutMs:500,migrationOwner:"repair-ambiguity-verifier"},{ clock: f.clock });
    let before;try{before=database.authority.timelineEvents.page({});}finally{database.close();}
    await assert.rejects(()=>f.service.repair({ runId:f.run.envelope.runId }, f.operation),/2 matching planned entries/u);
    const reopened=AuthorityDatabase.open(f.admission,{path:f.authorityPath,busyTimeoutMs:500,migrationOwner:"repair-ambiguity-verifier"},{ clock: f.clock });
    try{assert.deepEqual(reopened.authority.timelineEvents.page({}),before);}finally{reopened.close();}
  });

  it.each(["input-mismatch","audit-mismatch"])("refuses altered current %s without publishing a root",async fault=>{
    const f=await fixture(),raw=new DatabaseSync(f.authorityPath);
    const before=raw.prepare("SELECT * FROM run_evidence ORDER BY cursor").all();
    try {
      if(fault==="input-mismatch")raw.prepare("UPDATE runs SET lifecycle_json=json_set(lifecycle_json,'$.input.raw.eid',?,'$.input.parsed.value.eid',?) WHERE id=?").run("10812346","10812346",f.run.envelope.runId);
      else raw.prepare("UPDATE commands SET request_digest=? WHERE id=?").run("a".repeat(64),UUID_1);
    }finally{raw.close();}
    await assert.rejects(()=>f.service.repair({ runId:f.run.envelope.runId }, f.operation),/0 matching planned entries|identity-mismatch/u);
    const reopened=new DatabaseSync(f.authorityPath,{readOnly:true});
    try{assert.deepEqual(reopened.prepare("SELECT * FROM run_evidence ORDER BY cursor").all(),before);}finally{reopened.close();}
  });

  it("refuses when a required start-plan authority binding is absent", async () => {
    const f = await fixture();
    const database = AuthorityDatabase.open(f.admission, {
      path: f.authorityPath,
      busyTimeoutMs: 500,
      migrationOwner: "span-root-repair-test-mutate",
    }, { clock: f.clock });
    try {
      const orphan = RunRecordSchema.parse({
        ...QUEUED_RUN,
        envelope: {
          ...QUEUED_RUN.envelope,
          configSnapshotId: f.run.envelope.configSnapshotId,
          configFingerprint: f.run.envelope.configFingerprint,
          runId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          itemId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          traceId: "pl-170001-aaaa",
        },
      });
      database.authority.runs.enqueue(orphan);
    } finally {
      database.close();
    }
    await assert.rejects(
      () => f.service.repair({ runId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }, f.operation),
      /has no durable run session/u,
    );
  });
});
