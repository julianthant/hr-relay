import { unusedWorkerPool } from "../../../support/helpers/backend/unused-worker-pool.js";
import { PREFERENCES_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { releaseSeededWriteOwners } from "../../../support/helpers/timeline-write-fixture.js";
import { admitFixtureSlot } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { default as assert } from "node:assert/strict";
import fs, { renameSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterAll, it, vi } from "vitest";
import { composeWorkerPool } from "../../../../src/backend/app/composition/dashboard/compose.js";
import { scriptedWorkerSpawner, type ScriptedWorkerChild } from "../../../support/helpers/backend/fake-worker-port.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { rebuildRuntimeIsolation } from "../../../../src/backend/app/config/runtime-isolation.js";
import { doctorAuthorityStorage, StorageDoctorObservationChangedError } from "../../../../src/backend/storage/sqlite/storage-doctor.js";
import { composeRuntimePreflight } from "../../../../src/backend/app/preflight/runtime-admission.js";
import { createRuntimePreflightRunners } from "../../../../src/backend/app/preflight/runtime-runners.js";
import { claimWithPreflight, preflightSessionFactory } from "../../../../src/backend/app/preflight/worker-admission.js";
import { createCommandKernel, type CommandKernelDependencies } from "../../../../src/backend/runs/commands/command-kernel.js";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { createStartPlanService } from "../../../../src/backend/runs/commands/start-plan-service.js";
import { RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { workflowPreflightScope } from "../../../../src/backend/runs/start/preflight-scope.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import { requiredPreflightChecks } from "../../../../src/models/preflight/preflight.js";
import { ActorIdSchema, FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { PreflightAdmissionRefusal, PreflightAdmissionScopeSchema, PreflightObservationChangedError } from "../../../../src/rules/preflight/preflight-admission.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { NO_INTAKE_PROJECTIONS, UNWIRED_INTAKE_PARSER } from "../../../support/fixtures/intake-kernel-seams.js";
import { sequentialIdFactory } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { populatedProtectedRecord, runtimeFixture } from "../../../support/fixtures/preflight/runtime-fixture.js";
import { testWorkerPorts } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { ManualScheduler } from "../../../support/helpers/phase1f-executor-harness.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { sessionsFromDay } from "../../../../src/dashboard/surfaces/sessions/sessions-view-model.js";
import { sessionCommandEffect } from "../../../../src/dashboard/surfaces/sessions/session-command-effect.js";
import { CommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { servedFixtureSources } from "../../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { FIXTURE_START_PICKER_BOOTSTRAP as SERVED_CATALOG_BOOTSTRAP } from "../../../support/helpers/dashboard/mock-world/fixture-start.js";
import { launchWorkflows as launchServedWorkflows } from "../../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { parseWorkflows as parseServedWorkflows } from "../../../../src/dashboard/surfaces/shell/shell-model.js";
import { buildWorkflowCatalog as buildServedCatalog } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { AuthorityBackupService, AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";
import { AuthorityDatabase as StoreDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { assertBlockedRefusal, createRuntimeAdmissionFixture } from "../../../support/helpers/backend/runtime-admission-fixture.js";

const SERVED_FIXTURE = launchServedWorkflows(parseServedWorkflows(SERVED_CATALOG_BOOTSTRAP.workflows));
const SERVED_CATALOG = buildServedCatalog(SERVED_FIXTURE, servedFixtureSources(SERVED_FIXTURE));

{
const { harness, dispose, close } = createRuntimeAdmissionFixture();
afterAll(close);

it("descriptor scope is derived from graph systems rather than a caller capability list", async () => {
try {

  const h = await harness(); const scope = workflowPreflightScope(personLookupDescriptor, h.identity);
  assert.ok(scope.requestedCapabilities.includes("system.ucpath.prod"));
  assert.throws(() => workflowPreflightScope(personLookupDescriptor, { ...h.identity, descriptorFingerprint: FingerprintSchema.parse("f".repeat(64)) }), PreflightAdmissionRefusal);

} finally {
await dispose();
}
});

it("controlled worker process composition refuses preflight before spawn and admits a healthy positive control", async () => {
try {

  const h = await harness(); const children: ScriptedWorkerChild[] = [];
  const workerId = h.database.withAuthorityTransaction(repositories =>
    admitFixtureSlot(repositories, personLookupDescriptor.id, 1, h.clock.now().toISOString())).workerId;
  const workers = composeWorkerPool({
    admission: h.admission, sessionGeneration: 1, profileRoot: join(h.repoRoot, rebuildRuntimeIsolation.browserProfileRoot), database: h.database,
    clock: h.clock, scheduler: new ManualScheduler(h.clock, 0), maxWorkers: 4, ids: sequentialIdFactory("e"), preflight: h.preflight,
    lifecycle: new RunRecordService({ database: h.database, clock: h.clock, ids: sequentialIdFactory("l"), publishQueued: () => undefined }),
    launch: { command: "/fixture/node", prefixArgs: [], cwd: "/fixture", environment: {} },
    spawn: scriptedWorkerSpawner(children), settleExit: () => undefined, onFault: error => { throw error; } });
  const kernel = h.kernelWith({ pool: workers.seam });
  const command = (id: string) => ({ commandId: id, requestedAt: h.clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard",
    family: "worker-browser", type: "spawn-worker", target: { workflowId: personLookupDescriptor.id, expectedVersion: 1 }, payload: { workerId } });
  h.faults.add("browser.assets");
  assert.equal((await kernel.executeWorkerPool(command("11111111-1111-4111-8111-111111111111"))).state, "rejected");
  assert.equal(children.length, 0);
  h.faults.clear(); const healthy = command("22222222-2222-4222-8222-222222222222");
  assert.equal((await kernel.executeWorkerPool(healthy)).state, "applied"); assert.equal(children.length, 1);
  h.faults.add("browser.assets"); const probes = h.probes.length;
  assert.equal((await kernel.executeWorkerPool(healthy)).state, "already-applied"); assert.equal(children.length, 1); assert.equal(h.probes.length, probes);
  await workers.pool.stopAll("shutdown");

} finally {
await dispose();
}
});

it("retries a worker an earlier dashboard lifetime started, without a child of this process", async () => {
try {

  const h = await harness(); let spawns = 0;
  const slot = h.database.withAuthorityTransaction(repositories =>
    admitFixtureSlot(repositories, personLookupDescriptor.id, 1, h.clock.now().toISOString()));
  const workers = composeWorkerPool({
    admission: h.admission, sessionGeneration: 1, profileRoot: join(h.repoRoot, rebuildRuntimeIsolation.browserProfileRoot), database: h.database,
    clock: h.clock, scheduler: new ManualScheduler(h.clock, 0), maxWorkers: 4, ids: sequentialIdFactory("e"), preflight: h.preflight,
    lifecycle: new RunRecordService({ database: h.database, clock: h.clock, ids: sequentialIdFactory("l"), publishQueued: () => undefined }),
    launch: { command: "/fixture/node", prefixArgs: [], cwd: "/fixture", environment: {} },
    spawn: () => { spawns += 1; throw new Error("fixture-spawn-reached"); }, settleExit: () => undefined, onFault: error => { throw error; } });
  const kernel = h.kernelWith({ pool: workers.seam });
  assert.equal(workers.seam.assertMember({ workerId: slot.workerId, lifetimeId: null, expectedVersion: 0 }), "absent");
  const retry = CommandRequestSchema.parse({ commandId: "66666666-6666-4666-8666-666666666666", requestedAt: h.clock.now().toISOString(),
    requestedBy: "local-operator", source: "dashboard", family: "worker-browser", type: "retry-worker",
    target: { workerId: slot.workerId, workflowId: personLookupDescriptor.id, lifetimeId: null, expectedVersion: 0 } });
  await assert.rejects(async () => { await kernel.executeWorkerPool(retry); }, /fixture-spawn-reached/u);
  assert.equal(spawns, 1);

} finally {
await dispose();
}
});
}

{

const cleanup: (() => void | Promise<void>)[] = [];
const _afterEachFixture0 = async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); };
const signal = (): AbortSignal => new AbortController().signal;
async function harness(beforeCrmEndpoint?: () => Promise<void>) {
  const f = await runtimeFixture(["executor.run", "system.ucpath.prod", "system.crm.prod"]);
  const {root:repoRoot, clock}=f;
  const database=AuthorityDatabase.open({path:f.databasePath,busyTimeoutMs:250,migrationOwner:"setup-admission"},{ clock });
  cleanup.push(async () => {
    releaseSeededWriteOwners(database, clock.now().toISOString());
    database.close();
    await f.close();
  });
  const resolved = {...resolveConfigWithProvenance({},hostConfigFacts({}),clock),config:f.input.config,fingerprint:sha256Hex(canonicalJsonStringify(f.input.config))};
  const identity = { configSnapshotId: "66666666-6666-4666-8666-666666666666", configFingerprint: resolved.fingerprint };
  database.authority.runtimeConfig.initialize({ ...PREFERENCES_SNAPSHOT, configSnapshotId: identity.configSnapshotId, fingerprint: resolved.fingerprint,
    config: resolved.config, provenance: resolved.provenance, revision: 1, capturedAt: clock.now().toISOString(), capturedBy: "local-operator" });
  const descriptors = { resolve: (id: string) => id === personLookupDescriptor.id ? personLookupDescriptor : undefined };
  let probes=0;
  const preflight=composeRuntimePreflight({ admission: f.admission, credentials: f.credentials,duo:f.duo,database,clock,repoRoot,isolation:rebuildRuntimeIsolation,descriptors,
    descriptorSetHash:personLookupDescriptor.contractFingerprint,protectedSecrets:f.input.protectedSecrets,environment:{},
    runnerFactory:input=>createRuntimePreflightRunners({...input,browserExecutablePath:()=>f.executable,dashboard:f.input.dashboard,providerAvailability:f.input.providerAvailability}).map(runner=>({...runner,run(context){probes++;return runner.check === "endpoint.crm.prod" && beforeCrmEndpoint !== undefined ? (beforeCrmEndpoint()).then(() => runner.run(context)) : runner.run(context);}}))});
  let publications = 0;
  const lifecycle = new RunRecordService({ database, clock, ids: sequentialIdFactory("b"), publishQueued: run => { publications += 1; createTimelineEmitter({repository:database.authority.timelineEvents,clock}).emit(runQueuedSpanEvent({run,actorId:ActorIdSchema.parse("local-operator"),title:"Synthetic Setup admission proof"})); },
    admitQueuedRun: run => preflight.admission.assertReady(preflight.runScope(run.envelope, run.input.parsed.value)) });
  const plans = createStartPlanService({ authority: database, authorityRead: database, descriptors, clock, ids: sequentialIdFactory("a"),
    planTtlMs: 600_000, ...identity, plannedBy: "local-operator", preflight: preflight.admission });
  const unexpected = (): never => { throw new Error("Unexpected unrelated effect"); };
  const kernelDependencies: CommandKernelDependencies = { lifecycle, authority: database, clock, ids: sequentialIdFactory("c"), appVersion: "0.1.0", descriptors,
    preflight: preflight.admission, configIdentity: identity, intakeParser: UNWIRED_INTAKE_PARSER, intakeProjections: NO_INTAKE_PROJECTIONS,
    writeResolution: { recheck: unexpected, resolveAbsent: unexpected },
    workerRuntime: { pool: unusedWorkerPool(unexpected) } };
  const kernel = createCommandKernel(kernelDependencies);
  const ingress = { workflowId: personLookupDescriptor.id, submissions: [{ emplId: "10873698" }], dryRun: false };
  const command = (plan: ReturnType<typeof plans.plan>) => ({ commandId: "99999999-9999-4999-8999-999999999999", requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard", family: "start", type: "start-run",
    target: { workflowId: plan.workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints });
  return {f,clock,database,preflight,plans,kernel,lifecycle,ingress,command,kernelWith:(workerRuntime:CommandKernelDependencies["workerRuntime"])=>createCommandKernel({...kernelDependencies,workerRuntime}),get probes(){return probes;},get publications(){return publications;}};
}

it("opens CRM during authority writes while the full doctor still rejects mixed snapshots", async () => {
  const endpointReached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const backupReadReached = Promise.withResolvers<void>();
  let gateSession = false;
  const h = await harness(async () => {
    if (!gateSession) return;
    endpointReached.resolve();
    await release.promise;
  });
  let restoreRead: () => void = () => undefined;
  let doctorOutcome: Promise<unknown> | undefined;
  let openOutcome: Promise<unknown> | undefined;
  try {
    await h.plans.prepare?.(h.ingress, signal());
    const plan = h.plans.plan(h.ingress);
    assert.equal(h.kernel.execute(h.command(plan)).state, "applied");
    const run = h.database.authority.runs.listByWorkflow(plan.workflowId)[0];
    assert.ok(run);
    const scope = h.preflight.runScope(run.envelope, run.input.parsed.value);
    testWorkerPorts(h.database, h.clock, { path: h.f.databasePath, descriptor: personLookupDescriptor, poolIndex: 1 });
    const workerId = h.database.authority.workerSlots.list(personLookupDescriptor.id)[0].workerId;
    assert.equal((await claimWithPreflight({ candidateCurrent: () => true, prepareRun: async () => undefined, preflight: h.preflight, signal: signal(), claim: admit => h.lifecycle.claimNext({ commandId: "ffffffff-ffff-4fff-8fff-ffffffffffff", workflow: plan.workflowId, workerId,
      runtimeConfig: selectRunRuntime(h.database.authority),
    }, admit) })).state, "applied");
    let opens = 0;
    const reachedBrowser = new Error("session prerequisites passed");
    const factory = preflightSessionFactory({ probeProfile: async () => undefined, open: async () => { opens += 1; throw reachedBrowser; } }, h.preflight, scope);
    const open = {
      workerId, workflowId: personLookupDescriptor.id,
      system: "ucpath" as const, instance: "prod", configFingerprint: run.envelope.configFingerprint,
      acceptDownloads: false, exclusive: false, signal: signal(),
      duoCeremony: {} as Parameters<typeof factory.open>[0]["duoCeremony"],
    };
    await assert.rejects(factory.open(open), error => error === reachedBrowser);
    assert.equal(opens, 1);
    const directory = h.f.doctorOptions.backupDirectory;
    await new AuthorityBackupService(h.database.backup, { directory }, h.clock).request({
      trigger: "schema-migration", requiredGeneration: h.database.getMeta().authorityGeneration,
    });
    const createReadStream = fs.createReadStream;
    const spy = vi.spyOn(fs, "createReadStream").mockImplementation((...args) => {
      const stream = createReadStream(...args);
      if (String(args[0]).startsWith(directory)) {
        const read = stream._read.bind(stream);
        stream._read = size => {
          backupReadReached.resolve();
          void release.promise.then(() => read(size));
        };
      }
      return stream;
    });
    syncBuiltinESMExports();
    restoreRead = () => { spy.mockRestore(); syncBuiltinESMExports(); };
    doctorOutcome = doctorAuthorityStorage(h.f.admission, h.f.doctorOptions, h.clock, h.f.credentials).catch((error: unknown) => error);
    await backupReadReached.promise;
    gateSession = true;
    openOutcome = factory.open({ ...open, system: "crm" }).catch((error: unknown) => error);
    await endpointReached.promise;
    const generation = h.database.getMeta().authorityGeneration;
    const at = h.clock.now().toISOString();
    h.database.withAuthorityTransaction(repos => repos.notificationHealth.put({ concern: "disk-space", active: false, occurrence: 1, observedAt: at, createdAt: at, samples: [] }));
    assert.ok(h.database.getMeta().authorityGeneration > generation);
    release.resolve();
    const doctorError = await doctorOutcome;
    assert.ok(doctorError instanceof StorageDoctorObservationChangedError);
    assert.match(doctorError.message, /authority changed while the storage doctor awaited external evidence/u);
    assert.equal(await openOutcome, reachedBrowser);
    assert.equal(opens, 2);
    gateSession = false;
    const readSpans = StoreDatabase.stopped.inspectSpanRunAuthorityReadOnly.bind(StoreDatabase);
    const spans = vi.spyOn(StoreDatabase.stopped, "inspectSpanRunAuthorityReadOnly").mockImplementationOnce((...args) => {
      const snapshot = readSpans(...args);
      h.database.withAuthorityTransaction(repos => repos.notificationHealth.put({ concern: "wal-growth", active: false, occurrence: 1, observedAt: at, createdAt: at, samples: [] }));
      return snapshot;
    });
    const fullError = await h.preflight.admission.prepare(scope, signal()).catch((error: unknown) => error);
    spans.mockRestore();
    assert.ok(fullError instanceof PreflightObservationChangedError && fullError.reason === "observation-changed");
    assert.ok(fullError.cause instanceof StorageDoctorObservationChangedError);
    assert.match(fullError.cause.message, /authority changed while the storage doctor awaited external evidence/u);
  } finally {
    release.resolve();
    await Promise.allSettled([doctorOutcome, openOutcome]);
    restoreRead();
    await _afterEachFixture0();
  }
});

it("real detectors block enqueue for a missing workflow secret, then admit after explicit repair; replay remains read-only",async()=>{
try {

  const h=await harness();h.f.setProtected(populatedProtectedRecord("ucpathPassword"));
  const generation=h.database.getMeta().authorityGeneration;
  await assert.rejects(h.plans.prepare?.(h.ingress,signal())??Promise.reject(new Error("missing prepare")),PreflightAdmissionRefusal);
  assert.throws(()=>h.plans.plan(h.ingress),PreflightAdmissionRefusal);
  assert.equal(h.database.getMeta().authorityGeneration,generation);assert.equal(h.publications,0);assert.equal(h.database.authority.runs.listByWorkflow(h.ingress.workflowId).length,0);
  h.f.setProtected(populatedProtectedRecord());await h.plans.prepare?.(h.ingress,signal());const plan=h.plans.plan(h.ingress),command=h.command(plan);
  assert.equal(h.kernel.execute(command).state,"applied");assert.equal(h.publications,1);
  h.f.setProtected(populatedProtectedRecord("ucpathPassword"));await h.preflight.admission.prepare(h.preflight.currentScope(plan.workflowId),signal());const probes=h.probes;
  assert.equal(h.kernel.execute(command).state,"already-applied");assert.equal(h.probes,probes);assert.equal(h.publications,1);

} finally {
await _afterEachFixture0();
}
});
it("claim and browser consumers reject actual missing assets before effects, with healthy controls",async()=>{
try {

  const h=await harness();await h.plans.prepare?.(h.ingress,signal());const plan=h.plans.plan(h.ingress);assert.equal(h.kernel.execute(h.command(plan)).state,"applied");
  const original=h.database.authority.runs.listByWorkflow(plan.workflowId)[0];assert.ok(original);
  testWorkerPorts(h.database, h.clock, { path: h.f.databasePath, descriptor: personLookupDescriptor, poolIndex: 1 });
  const workerId = h.database.authority.workerSlots.list(personLookupDescriptor.id)[0].workerId;
  const request={commandId:"ffffffff-ffff-4fff-8fff-ffffffffffff",workflow:plan.workflowId,workerId,runtimeConfig:selectRunRuntime(h.database.authority)};
  renameSync(h.f.executable,`${h.f.executable}.parked`);h.clock.advanceWall(60_000);h.clock.advanceMonotonic(60_000);
  const generation=h.database.getMeta().authorityGeneration;
  assertBlockedRefusal(await claimWithPreflight({ candidateCurrent: () => true,prepareRun:async()=>undefined,preflight:h.preflight,signal:signal(),claim:admit=>h.lifecycle.claimNext(request,admit)}), original.envelope.runId);
  assert.equal(h.database.getMeta().authorityGeneration,generation);assert.deepEqual(h.database.authority.runs.get(original.envelope.runId),original);
  renameSync(`${h.f.executable}.parked`,h.f.executable);
  await h.preflight.admission.prepare(h.preflight.runScope(original.envelope, original.input.parsed.value), signal());
  assert.equal((await claimWithPreflight({ candidateCurrent: () => true,prepareRun:async()=>undefined,preflight:h.preflight,signal:signal(),claim:admit=>h.lifecycle.claimNext(request,admit)})).state,"applied");
  let opens = 0;
  const factory = preflightSessionFactory({ probeProfile: async () => undefined, open: async () => {
    opens += 1;
    throw new Error("counted browser effect");
  } }, h.preflight, h.preflight.runScope(original.envelope, original.input.parsed.value));
  const open={workerId:workerId,workflowId:personLookupDescriptor.id,system:"ucpath" as const,instance:"prod",configFingerprint:original.envelope.configFingerprint,acceptDownloads:false,exclusive:false,signal:signal(),duoCeremony:{} as Parameters<typeof factory.open>[0]["duoCeremony"]};
  await assert.rejects(factory.open(open),/counted browser effect/u);assert.equal(opens,1);
  renameSync(h.f.executable, `${h.f.executable}.parked`);
  await assert.rejects(factory.open(open), error => error instanceof PreflightAdmissionRefusal && error.reason === "blocked");
  assert.equal(opens, 1);
  renameSync(`${h.f.executable}.parked`, h.f.executable);
  h.f.setProtected(populatedProtectedRecord("ucpathPassword"));await assert.rejects(factory.open(open),PreflightAdmissionRefusal);assert.equal(opens,1);

} finally {
await _afterEachFixture0();
}
});
it("real-detector worker process composition refuses preflight before spawn and admits a healthy positive control", async () => {
try {

  const h = await harness(); const children: ScriptedWorkerChild[] = [];
  const workers = composeWorkerPool({
    admission: h.f.admission, sessionGeneration: 1, profileRoot: h.f.input.config.paths.browserProfileRoot, database: h.database,
    clock: h.clock, scheduler: new ManualScheduler(h.clock, 0), maxWorkers: 4, ids: sequentialIdFactory("e"), preflight: h.preflight,
    lifecycle: new RunRecordService({ database: h.database, clock: h.clock, ids: sequentialIdFactory("l"), publishQueued: () => undefined }),
    launch: { command: "/fixture/node", prefixArgs: [], cwd: "/fixture", environment: {} },
    spawn: scriptedWorkerSpawner(children), settleExit: () => undefined, onFault: error => { throw error; } });
  const kernel = h.kernelWith({ pool: workers.seam });
  renameSync(h.f.executable,`${h.f.executable}.parked`);
  const plan = { commandId: "33333333-3333-4333-8333-333333333333", requestedAt: h.clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard", family: "worker-browser", type: "plan-worker-count", target: { workflowId: personLookupDescriptor.id, expectedVersion: 0 }, payload: { desiredWorkers: 1 } };
  const refused = await kernel.executeWorkerPool(plan);
  assert.strictEqual(refused.state, "rejected");
  assert.match(refused.message, /browser\.assets/u);
  assert.equal(h.database.authority.workerPools.get(personLookupDescriptor.id), undefined);
  assert.deepEqual(h.database.authority.workerSlots.list(personLookupDescriptor.id), []);
  assert.equal(children.length, 0, "the explicit addition refuses before spawn");
  assert.equal((await kernel.executeWorkerPool({ ...plan, commandId: "33333333-3333-4333-8333-333333333334" }, true)).state, "applied");
  const slot = h.database.authority.workerSlots.list(personLookupDescriptor.id)[0]; assert.ok(slot);
  const command = (id: string) => ({ commandId: id, requestedAt: h.clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard",
    family: "worker-browser", type: "spawn-worker", target: { workflowId: personLookupDescriptor.id, expectedVersion: h.database.authority.workerPools.get(personLookupDescriptor.id)?.version }, payload: { workerId: slot.workerId } });
  assert.equal((await kernel.executeWorkerPool(command("11111111-1111-4111-8111-111111111111"))).state, "rejected");
  assert.equal(children.length, 0);
  renameSync(`${h.f.executable}.parked`,h.f.executable); const healthy = command("22222222-2222-4222-8222-222222222222");
  assert.equal((await kernel.executeWorkerPool(healthy)).state, "applied"); assert.equal(children.length, 1);
  renameSync(h.f.executable,`${h.f.executable}.parked`); const probes = h.probes;
  assert.equal((await kernel.executeWorkerPool(healthy)).state, "already-applied"); assert.equal(children.length, 1); assert.equal(h.probes, probes);
  renameSync(`${h.f.executable}.parked`,h.f.executable);
  await workers.pool.stopAll("shutdown");

} finally {
await _afterEachFixture0();
}
});

it("a capacity plan serves a not-started card beside its live peer, and the card's Retry requires readiness", async () => {
try {

  const h = await harness(); const children: ScriptedWorkerChild[] = [];
  const workers = composeWorkerPool({
    admission: h.f.admission, sessionGeneration: 1, profileRoot: h.f.input.config.paths.browserProfileRoot, database: h.database,
    clock: h.clock, scheduler: new ManualScheduler(h.clock, 0), maxWorkers: 4, ids: sequentialIdFactory("e"), preflight: h.preflight,
    lifecycle: new RunRecordService({ database: h.database, clock: h.clock, ids: sequentialIdFactory("l"), publishQueued: () => undefined }),
    launch: { command: "/fixture/node", prefixArgs: [], cwd: "/fixture", environment: {} },
    spawn: scriptedWorkerSpawner(children), settleExit: () => undefined, onFault: error => { throw error; } });
  const kernel = h.kernelWith({ pool: workers.seam });
  const projection = createOperatorProjection({ database: h.database, reader: h.lifecycle, workerMembers: () => workers.pool.snapshot(),
    descriptors: { resolve: id => id === personLookupDescriptor.id ? personLookupDescriptor : undefined },
    stateRoot: h.f.input.config.paths.stateRoot, clock: h.clock, appVersion: "0.1.0", descriptorSetHash: FingerprintSchema.parse("a".repeat(64)),
    ledger: { foldActivityRange: () => { throw new Error("unrequested activity"); } } });
  const catalog = SERVED_CATALOG;
  const served = () => { projection.rebuildFromTimeline(); return projection.buildDashboardDayWire(h.clock.now().toISOString().slice(0, 10)); };
  const envelope = (commandId: string) => ({ commandId, requestedAt: h.clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard", family: "worker-browser" });
  const plan = (commandId: string, desiredWorkers: number, planOnly = false) => kernel.executeWorkerPool({ ...envelope(commandId), type: "plan-worker-count",
    target: { workflowId: personLookupDescriptor.id, expectedVersion: h.database.authority.workerPools.get(personLookupDescriptor.id)?.version ?? 0 }, payload: { desiredWorkers } }, planOnly);

  assert.equal((await plan("44444444-4444-4444-8444-444444444441", 1)).state, "applied"); assert.equal(children.length, 1);
  renameSync(h.f.executable, `${h.f.executable}.parked`);
  assert.equal((await plan("44444444-4444-4444-8444-444444444442", 2, true)).state, "applied", "planning capacity does not require launch readiness");
  assert.equal(children.length, 1, "planning capacity does not spawn a worker");

  const day = served();
  assert.equal(day.workerAuthority.state, "present");
  const [peer, added] = [1, 2].map(ordinal => day.workerCards.find(card => card.member.ordinal === ordinal));
  assert.ok(peer && added);
  assert.equal(peer.state, "idle"); assert.equal(peer.controls?.basis.state, "present");
  const peerBasis = peer.controls?.basis.state === "present" ? peer.controls.basis.value : undefined; assert.notEqual(peerBasis?.lifetimeId, null);
  assert.equal(added.state, "failed"); assert.equal(added.stopReason, "not-started"); assert.equal(added.endedAt, undefined);
  assert.deepEqual(added.controls, { basis: { state: "present", value: { lifetimeId: null, version: 0 } } });
  const view = sessionsFromDay(day, catalog, h.clock.now().toISOString());
  assert.equal(view.state, "ready");
  assert.deepEqual(view.state === "ready" ? view.workers.filter(worker => worker.id === added.workerId) : undefined, [], "a worker with no open window has no card");

  const retry = (commandId: string) => CommandRequestSchema.parse({ ...envelope(commandId), type: "retry-worker",
    target: { workerId: added.workerId, workflowId: added.workflowId, lifetimeId: null, expectedVersion: 0 } });
  assert.equal((await kernel.executeWorkerPool(retry("55555555-5555-4555-8555-555555555551"))).state, "rejected", "Retry preflights again");
  assert.equal(children.length, 1);
  renameSync(`${h.f.executable}.parked`, h.f.executable);
  const corrected = retry("55555555-5555-4555-8555-555555555552");
  assert.equal((await kernel.executeWorkerPool(corrected)).state, "applied"); assert.equal(children.length, 2);

  const after = served();
  assert.equal(after.workerAuthority.state, "present");
  assert.ok(sessionCommandEffect(after, corrected), "the served card shows the Retry's effect");
  const restarted = after.workerCards.find(card => card.workerId === added.workerId);
  assert.ok(restarted && restarted.state !== "failed" && restarted.stopReason === undefined);
  const peerAfter = after.workerCards.find(card => card.workerId === peer.workerId);
  assert.deepEqual(peerAfter?.controls, peer.controls, "the live peer keeps its member and fence");
  await workers.pool.stopAll("shutdown");

} finally {
await _afterEachFixture0();
}
});

it("an unavailable optional executable provider leaves real unrelated admission usable; stale config refuses before probes",async()=>{
try {

  const h=await harness();const scope=h.preflight.currentScope(h.ingress.workflowId);
  Reflect.set(h.f.input.providerAvailability, "census/geocode.census", false);
  const optional={...scope,requestedCapabilities:[...scope.requestedCapabilities,"provider.census" as const]};
  const report=await h.preflight.admission.prepare(optional,signal());
  assert.equal(report.results.find(check=>check.check==="provider.census")?.status,"warning");h.preflight.admission.assertReady(optional);
  const probes=h.probes;
  await assert.rejects(h.preflight.admission.prepare({...scope,configFingerprint:"f".repeat(64) as typeof scope.configFingerprint},signal()));assert.equal(h.probes,probes);
  await h.plans.prepare?.(h.ingress,signal());assert.equal(h.kernel.execute(h.command(h.plans.plan(h.ingress))).state,"applied");assert.equal(h.publications,1);

} finally {
await _afterEachFixture0();
}
});
}


for (const capability of ["dashboard.serve", "executor.run"] as const) it(`the default runtime factory verifies actual credential-owned authority for ${capability}`, async () => {
  const f = await runtimeFixture([capability]);
  const database = AuthorityDatabase.open({ path: f.databasePath, busyTimeoutMs: 250, migrationOwner: "default-preflight-owner" }, { clock: f.clock });
  try {
    const config = f.input.config, fingerprint = sha256Hex(canonicalJsonStringify(config));
    database.authority.runtimeConfig.initialize({ ...PREFERENCES_SNAPSHOT, configSnapshotId: f.input.scope.configSnapshotId, fingerprint,
      config, provenance: resolveConfigWithProvenance({}, hostConfigFacts({}), f.clock).provenance,
      revision: 1, capturedAt: f.clock.now().toISOString(), capturedBy: "local-operator" });
    const scope = PreflightAdmissionScopeSchema.parse({ ...f.input.scope, configFingerprint: fingerprint, requestedCapabilities: [capability] });
    const preflight = composeRuntimePreflight({ admission: f.admission, credentials: f.credentials, database,
      clock: f.clock, repoRoot: f.root, isolation: rebuildRuntimeIsolation, descriptors: { resolve: () => undefined },
      descriptorSetHash: scope.descriptorFingerprint, protectedSecrets: { read: () => f.credentials.read() }, environment: {} });
    const generation = database.getMeta().authorityGeneration;
    const report = await preflight.admission.prepare(scope, new AbortController().signal);
    assert.deepEqual(report.results.map(result => result.check).sort(), [...requiredPreflightChecks([capability])].sort());
    assert.equal(report.results.find(result => result.check === "authority.health")?.status, "pass");
    assert.equal(database.getMeta().authorityGeneration, generation);
  } finally { database.close(); await f.close(); }
});

for (const fault of ["missing", "foreign", "stale"] as const) it(`the default runtime composition refuses a ${fault} credential owner before protected value reads`, async () => {
  const f = await runtimeFixture(["executor.run"]), foreign = fault === "foreign" ? await runtimeFixture(["executor.run"]) : undefined;
  const database = AuthorityDatabase.open({ path: f.databasePath, busyTimeoutMs: 250, migrationOwner: "preflight-owner-refusal" }, { clock: f.clock });
  let secretReads = 0;
  const input = { admission: f.admission, credentials: f.credentials, database, clock: f.clock, repoRoot: f.root,
    isolation: rebuildRuntimeIsolation, descriptors: { resolve: () => undefined }, descriptorSetHash: personLookupDescriptor.contractFingerprint,
    protectedSecrets: { read: () => { secretReads++; return f.credentials.read(); } }, environment: {} };
  try {
    composeRuntimePreflight(input);
    if (fault === "missing") Reflect.deleteProperty(input, "credentials");
    else if (fault === "foreign") { assert.ok(foreign); input.credentials = foreign.credentials; }
    else { database.close(); f.admission.release(); }
    assert.throws(() => composeRuntimePreflight(input), fault === "stale"
      ? /runtime-admission: missing or released admission/u : /credential-store-owner-mismatch/u);
    assert.equal(secretReads, 0);
  } finally { database.close(); await foreign?.close(); await f.close(); }
});
