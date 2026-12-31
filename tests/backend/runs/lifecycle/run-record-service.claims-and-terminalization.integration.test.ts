import { readableWorkflowDescriptor } from "../../../../src/backend/app/registries/workflow-descriptors.js";
import { ONBOARDING_INPUT_EXAMPLE, OnboardingCanonicalValueSchema, OnboardingInput } from "../../../../src/models/workflows/onboarding/input.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { seedHistoricalRun } from "../../../support/fixtures/historical-run.js";
import { isOwnerLost, requireLifecycleApplied, RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { boundProfileCredentials } from "../../../support/helpers/admission-fixture.js";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { childPolicyModules } from "../../../support/fixtures/child-execution-workflows.js";
import { plan1Stores } from "../../../support/fixtures/plan1-operation-workflows.js";
import { canonicalChildExecution } from "../../../support/helpers/backend/canonical-child-execution.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";
import { testAdmittedWorker, testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { CANONICAL_WORKER_ID as WORKER_ID, createRunRecordServiceTestWorld } from "../../../support/helpers/backend/run-record-service-world.js";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { CONFIG_SNAPSHOT, GATE_RESULT, HASH_A, LATER, NOW, UUID_5 } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { RUN_SESSION, RUN_SESSION_ID, WORKFLOW_ID } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";
import { composeProfileActivity } from "../../../../src/backend/profiles/profile-runtime.js";

const { fixture, created, runningRun, parkedWriteIntent, failureTerminalRequest, cleanup } = createRunRecordServiceTestWorld();

const executorWorld = createRunExecutorTestWorld();
const LOGOUT_CANCELLED = `RUN_LOGOUT_CANCELLED: ${ERROR_CATALOG.RUN_LOGOUT_CANCELLED.text}`;
const logoutActivity = (input: Pick<Parameters<typeof composeProfileActivity>[0], "admission" | "database" | "clock" | "lifecycle">) =>
  composeProfileActivity({ ...input, supervisor: { snapshot: () => [], stopAll: async () => [] } });
afterEach(cleanup);
afterEach(executorWorld.cleanup);

describe("canonical run-record service", () => {

  it("#1 reserves distinct monotonically increasing item and workflow ordinals", async () => {
    const { service, request, database, published } = await fixture();
    const before = database.getMeta().authorityGeneration;
    const runs = Array.from({ length: 5 }, (_, index) => created(service, {
      ...request, commandId: `20000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    }));
    assert.deepEqual(runs.map((run) => run.envelope.attempt), [1, 2, 3, 4, 5]);
    assert.deepEqual(runs.map((run) => run.runNumber), [1, 2, 3, 4, 5]);
    assert.equal(new Set(runs.map((run) => run.envelope.runId)).size, 5);
    assert.equal(database.getMeta().authorityGeneration, before + 5);
    assert.equal(published.length, 5);
  });

  it.each(["shared", "reopened"])("refuses creation without a resolver on the %s database", async handle => {
    const f = await fixture();
    using reopened = AuthorityDatabase.open(f.admission,
      { path: join(f.root, "state.db"), migrationOwner: "admission-proof", busyTimeoutMs: 250 },
      { clock: f.clock, credentials: boundProfileCredentials(f.admission) });
    const database = handle === "shared" ? f.database : reopened;
    const service = new RunRecordService({ database, clock: f.clock,
      ids: { uuid: () => assert.fail("refusal must precede ID reservation") },
      publishQueued: () => assert.fail("refusal must precede publication") });
    const request = { ...f.request, dryRun: false };
    assert.deepEqual(service.create(request), { state: "refused", refusal: { reason: "policy-refused" } });
    assert.deepEqual(database.authority.runs.listByWorkflow(request.workflow), []);
    assert.equal(database.authority.lifecycleJournal.getCommand(request.commandId), undefined);
  });

  it.each([false, true])("refuses an unsupported preview before recording optional creation metadata and retains it on live admission: %s", async supplied => {
    const { service, request, database } = await fixture();
    database.authority.runSessions.insert(RUN_SESSION);
    const metadata = supplied ? { sessionId: RUN_SESSION_ID, appVersion: "0.1.0" } : {};
    const candidate = { ...request, ...metadata };
    assert.deepEqual(service.create({ ...candidate, dryRun: true }), { state: "refused", refusal: { reason: "policy-refused" } });
    assert.equal(database.authority.lifecycleJournal.getCommand(request.commandId), undefined);
    assert.deepEqual(database.authority.runs.listByWorkflow(request.workflow), []);
    const run = created(service, candidate);
    assert.equal(run.sessionId, supplied ? RUN_SESSION_ID : undefined);
    assert.equal(run.appVersion, supplied ? "0.1.0" : undefined);
    assert.deepEqual(database.authority.runs.get(run.envelope.runId), run);
  });

  it("#3 refuses a missing parent and retry source without reserving ordinals", async () => {
    const { service, request, database } = await fixture();
    const before = database.getMeta().authorityGeneration;
    assert.deepEqual(service.create({ ...request, parent: { runId: UUID_5, tracePrefix: "pl-170000-5555", edgeId: "member" } }),
      { state: "refused", refusal: { reason: "parent-missing" } });
    assert.deepEqual(service.create({ ...request, retryOf: UUID_5 }),
      { state: "refused", refusal: { reason: "retry-of-missing" } });
    assert.equal(database.getMeta().authorityGeneration, before);
    assert.equal(created(service, request).envelope.attempt, 1);
  });

  it("refuses an absent runtime token and preserves queued authority", async () => {
    const { service, request, database } = await fixture();
    const run = created(service, request);
    const before = database.getMeta().authorityGeneration;
    assert.deepEqual(service.claimNext({ commandId: UUID_5, workflow: WORKFLOW_ID, workerId: WORKER_ID }),
      { state: "refused", refusal: { reason: "runtime-stale" } });
    assert.deepEqual(service.read(run.envelope.runId), { state: "present", disposition: "live", run });
    assert.equal(database.getMeta().authorityGeneration, before);
  });

  it("#4 grants a queued row once and refuses a busy worker", async () => {
    const { service, request, runtimeConfig } = await fixture();
    const run = created(service, request);
    const first = service.claimNext({ commandId: UUID_5, workflow: WORKFLOW_ID, workerId: WORKER_ID, runtimeConfig });
    assert.equal(first.state, "applied");
    if (first.state !== "applied") throw new Error("claim refused");
    assert.equal(first.run.envelope.runId, run.envelope.runId);
    assert.equal(first.run.claimGeneration, 1);
    assert.equal(first.run.version, 2);
    assert.deepEqual(service.claimNext({ commandId: "50000000-0000-4000-8000-000000000010", workflow: WORKFLOW_ID, workerId: WORKER_ID, runtimeConfig }),
      { state: "refused", refusal: { reason: "worker-busy", runId: run.envelope.runId } });
  });

  it("#4 claims the first eligible row after dependency filtering and total ordering", async () => {
    const { root: compiled, modules } = childPolicyModules("cascade");
    const h = await executorWorld.executorHarness({ descriptor: compiled.descriptor, stores: plan1Stores });
    const { database, clock, path } = h.authority;
    const execution = canonicalChildExecution(h.deps, database, path,
      id => modules.find(module => module.descriptor.id === id)?.descriptor);
    const service = execution.lifecycle;
    const blocked = execution.start(compiled.descriptor, { emplId: "10800000", text: "same", mode: "ok" }, { dryRun: false });
    assert.equal((await execution.step(blocked, executorWorld.SIGNAL)).outcome.state, "yielded-delegation");
    const children = database.authority.runs.listChildren(blocked.envelope.runId);
    assert.equal(children.length, 1);
    const child = children[0]; assert.ok(child);
    assert.equal(database.authority.dependencies.readiness(blocked.envelope.runId, "join").state, "waiting");
    const parent = database.authority.runs.get(blocked.envelope.runId); assert.ok(parent);
    assert.equal(parent.lifecycle.state, "queued");
    assert.equal(parent.envelope.priority, "interactive");
    const active = database.authority.runtimeConfig.get(); assert.ok(active);
    const runtimeConfig = { generation: active.generation, settingsRevision: active.settingsRevision,
      settingsFingerprint: active.settingsFingerprint, configFingerprint: active.configFingerprint };
    const firstOwner = testWorkerLifetime(database, compiled.descriptor.id, 1);
    const childClaim = service.claimNext({ commandId: randomUUID(), workflow: compiled.descriptor.id,
      workerId: firstOwner.workerId, runtimeConfig });
    assert.equal(childClaim.state, "applied");
    assert.ok("run" in childClaim);
    assert.equal(childClaim.run.envelope.runId, child.envelope.runId);
    assert.equal(childClaim.run.lifecycle.state, "claimed");
    assert.ok("workerId" in childClaim.run.lifecycle);
    assert.equal(childClaim.run.lifecycle.workerId, firstOwner.workerId);
    const request = { commandId: randomUUID(), code: compiled.descriptor.code, matchKey: "claim-order",
      workflow: compiled.descriptor.id, descriptorVersion: compiled.descriptor.version,
      contractFingerprint: compiled.descriptor.contractFingerprint, configFingerprint: blocked.envelope.configFingerprint,
      configSnapshotId: blocked.envelope.configSnapshotId, resolvedInstance: blocked.envelope.resolvedInstance,
      priority: blocked.envelope.priority, shape: blocked.envelope.shape, dryRun: false,
      input: blocked.input, runtimeConfig };
    const olderBulk = requireLifecycleApplied(service.create({
      ...request,
      commandId: "51000000-0000-4000-8000-000000000006",
      matchKey: "claim-older-bulk",
      priority: "bulk",
    }, { title: "Claim order fixture", actorId: "local-operator" }));
    const newerInteractive = requireLifecycleApplied(service.create({
      ...request,
      commandId: "51000000-0000-4000-8000-000000000007",
      matchKey: "claim-newer-interactive",
      priority: "interactive",
    }, { title: "Claim order fixture", actorId: "local-operator" }));

    const owner = testAdmittedWorker(database, clock, { path, workflow: compiled.descriptor.id, poolIndex: 2, browserSystems: [] });
    const generation = database.getMeta().authorityGeneration;
    const claim = service.claimNext({
      commandId: "51000000-0000-4000-8000-000000000008",
      workflow: compiled.descriptor.id,
      workerId: owner.workerId,
      runtimeConfig,
    });
    assert.equal(claim.state, "applied");
    if (claim.state !== "applied") throw new Error("eligible claim refused");
    assert.equal(claim.run.envelope.runId, newerInteractive.envelope.runId);
    assert.equal(service.read(blocked.envelope.runId).state, "present");
    assert.equal(service.read(olderBulk.envelope.runId).state, "present");
    assert.deepEqual(database.authority.runs.get(blocked.envelope.runId), parent);
    assert.deepEqual(database.authority.runs.get(olderBulk.envelope.runId), olderBulk);
    assert.equal(database.getMeta().authorityGeneration, generation + 1);
    assert.equal(execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "cancel", source: "dashboard",
      requestedBy: "local-operator", requestedAt: clock.now().toISOString(),
      target: { runId: child.envelope.runId, expectedVersion: childClaim.run.version },
    }).state, "applied");
    const requestedChild = database.authority.runs.get(child.envelope.runId); assert.ok(requestedChild);
    assert.equal(requestedChild.cancelRequested, true);
    const childDescriptor = modules.find(module => module.descriptor.id === child.envelope.workflow)?.descriptor;
    assert.ok(childDescriptor);
    assert.equal(service.terminalize({ kind: "cancelled", commandId: randomUUID(), runId: child.envelope.runId,
      expectedVersion: requestedChild.version, claim: { workerId: firstOwner.workerId, claimGeneration: childClaim.run.claimGeneration },
      endedAt: clock.now().toISOString() }, childDescriptor).state, "applied");
    assert.deepEqual(database.authority.dependencies.readiness(blocked.envelope.runId, "join"), { state: "ready" });
    assert.equal(database.authority.dependencies.readiness(blocked.envelope.runId, "cancel").state, "ready");
  });

  it("skips an older launch-held Onboarding run and claims same-priority eligible work in order", async () => {
    const { database, clock, request, runtimeConfig, root } = await fixture();
    const descriptor = readableWorkflowDescriptor("onboarding");
    assert.ok(descriptor);
    const workflow = descriptor.id;
    const worker = (poolIndex: number) => testAdmittedWorker(database, clock, {
      path: join(root, "state.db"), workflow, poolIndex, browserSystems: ["crm", "ucpath", "i9"],
    }).workerId;
    const firstWorker = worker(1), secondWorker = worker(2);
    const lifecycle = new RunRecordService({ database, clock, ids: { uuid: randomUUID },
      resolveDescriptor: readableWorkflowDescriptor, publishQueued: () => assert.fail("claim cannot enqueue a run") });
    const enqueue = (mode: "new-hire" | "rehire", dryRun: boolean) => {
      const raw = { ...ONBOARDING_INPUT_EXAMPLE, mode };
      return seedHistoricalRun(database, clock, { ...request, commandId: randomUUID(), code: descriptor.code, workflow, dryRun,
        descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint,
        resolvedInstance: { crm: "prod", ucpath: "prod", i9: "prod" },
        input: { raw, ingressSchemaHash: deriveSchemaHash(OnboardingInput, "input"),
          parsed: { schemaHash: deriveSchemaHash(OnboardingCanonicalValueSchema, "output"),
            value: OnboardingCanonicalValueSchema.parse(raw), protectedBindings: [] } },
      });
    };
    const held = enqueue("new-hire", false);
    clock.advanceWall(1000);
    const rehire = enqueue("rehire", false);
    clock.advanceWall(1000);
    const preview = enqueue("new-hire", true);
    assert.equal(rehire.envelope.priority, held.envelope.priority);
    assert.equal(preview.envelope.priority, held.envelope.priority);
    const claim = (workerId: string, admit: (run: RunRecord) => void) =>
      lifecycle.claimNext({ commandId: randomUUID(), workflow, workerId, runtimeConfig }, admit);
    const refused = new Error("synthetic final admission refusal");
    assert.throws(() => claim(firstWorker, run => {
      assert.equal(run.envelope.runId, rehire.envelope.runId);
      throw refused;
    }), error => error === refused);
    assert.deepEqual(database.authority.runs.get(rehire.envelope.runId), rehire);
    for (const [workerId, expected] of [[firstWorker, rehire], [secondWorker, preview]] as const) {
      const claimed = requireLifecycleApplied(claim(workerId, run => assert.equal(run.envelope.runId, expected.envelope.runId)));
      assert.deepEqual(claimed.envelope, expected.envelope);
      assert.equal(claimed.claimGeneration, expected.claimGeneration + 1);
      assert.ok(claimed.lifecycle.state === "claimed");
      assert.equal(claimed.lifecycle.workerId, workerId);
    }
    const runId = held.envelope.runId;
    assert.deepEqual(lifecycle.read(runId), { state: "present", disposition: "live", run: held });
    const cancelled = requireLifecycleApplied(lifecycle.transition({ commandId: randomUUID(), runId, expectedVersion: held.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: clock.now().toISOString() } }));
    assert.ok(cancelled.lifecycle.state === "terminal");
    assert.equal(cancelled.lifecycle.outcome, "cancelled");
    assert.equal(cancelled.claimGeneration, held.claimGeneration);
  });

  it("admits ordinary Person Lookup and refuses an unsupported preview before reservation", async () => {
    const { database, clock, request } = await fixture();
    const service = new RunRecordService({ database, clock, ids: { uuid: randomUUID }, publishQueued: () => {},
      resolveDescriptor: id => id === personLookupDescriptor.id ? personLookupDescriptor : undefined });
    const lookup = { ...request, descriptorVersion: personLookupDescriptor.version, contractFingerprint: personLookupDescriptor.contractFingerprint };
    const denied = service.create({ ...lookup, dryRun: true });
    assert.ok(denied.state === "refused" && denied.refusal.reason === "policy-refused");
    assert.equal(database.authority.lifecycleJournal.getCommand(lookup.commandId), undefined);
    assert.deepEqual(database.authority.runs.listByWorkflow(lookup.workflow), []);
    const run = created(service, lookup);
    assert.equal(run.envelope.dryRun, false);
    assert.equal(run.envelope.attempt, 1);
    assert.equal(run.runNumber, 1);
  });

  it("#25 preserves spent attempt and run number after deleting the highest row", async () => {
    const { service, request, database, runtimeConfig } = await fixture();
    const source = created(service, {
      ...request,
      descriptorVersion: personLookupDescriptor.version,
      contractFingerprint: personLookupDescriptor.contractFingerprint,
    });
    const settledSource = service.transition({ commandId: UUID_5, runId: source.envelope.runId, expectedVersion: 1,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW } });
    assert.equal(settledSource.state, "applied");
    const highest = created(service, {
      ...request,
      commandId: "30000000-0000-4000-8000-000000000001",
      descriptorVersion: personLookupDescriptor.version,
      contractFingerprint: personLookupDescriptor.contractFingerprint,
    });
    assert.equal(highest.envelope.attempt, 2);
    assert.equal(highest.runNumber, 2);
    const settledHighest = service.transition({
      commandId: "30000000-0000-4000-8000-000000000002",
      runId: highest.envelope.runId,
      expectedVersion: highest.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW },
    });
    assert.equal(settledHighest.state, "applied");
    const deleted = service.delete({ commandId: "30000000-0000-4000-8000-000000000003",
      runId: highest.envelope.runId, expectedVersion: 2 });
    assert.equal(deleted.state, "deleted");
    const tombstone = database.authority.deletedRuns.get(highest.envelope.runId);
    assert.equal(tombstone?.attempt, 2);
    assert.equal(tombstone?.runNumber, 2);
    assert.equal(tombstone?.ordinalSource, "tombstone");
    const next = service.retry({
      commandId: "30000000-0000-4000-8000-000000000004",
      runId: source.envelope.runId,
      expectedVersion: 2,
      runtimeConfig,
    }, personLookupDescriptor);
    assert.equal(next.state, "applied");
    if (next.state !== "applied") throw new Error("retry after highest tombstone refused");
    assert.equal(next.run.envelope.dryRun, false);
    assert.equal(next.run.envelope.attempt, 3);
    assert.equal(next.run.runNumber, 3);
    assert.equal(service.read(highest.envelope.runId).state, "deleted");
  });

  it("persists a cancellation request without changing the claimed lifecycle or fence", async () => {
    const { service, request, runtimeConfig } = await fixture();
    const run = created(service, request);
    const claim = service.claimNext({ commandId: UUID_5, workflow: WORKFLOW_ID, workerId: WORKER_ID, runtimeConfig });
    if (claim.state !== "applied") throw new Error("claim refused");
    const cancelled = service.transition({ commandId: "40000000-0000-4000-8000-000000000001",
      runId: run.envelope.runId, expectedVersion: claim.run.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW } });
    assert.equal(cancelled.state, "applied");
    if (cancelled.state !== "applied") throw new Error("cancel request refused");
    assert.deepEqual(cancelled.run, { ...claim.run, cancelRequested: true, version: claim.run.version + 1 });
    const renewed = service.renewClaim({ commandId: "40000000-0000-4000-8000-000000000002",
      runId: run.envelope.runId, claim: { workerId: WORKER_ID, claimGeneration: 1 } });
    assert.equal(renewed.state, "applied");
    if (renewed.state !== "applied") throw new Error("renew refused");
    assert.equal(renewed.run.cancelRequested, true);
    assert.equal(renewed.run.lifecycle.state, "claimed");
  });

  it("pauses a claimed operation and its never-claimed member on logout instead of cascading a cancel", async () => {
    const { service, request, runtimeConfig, database, admission, clock } = await fixture();
    const anchor = runningRun(service, { ...request, shape: "operation" }, runtimeConfig);
    const member = created(service, { ...request, commandId: randomUUID(), matchKey: "logout-paused-member",
      descriptorVersion: personLookupDescriptor.version, contractFingerprint: personLookupDescriptor.contractFingerprint,
      shape: "operation-member", parent: { runId: anchor.envelope.runId, tracePrefix: anchor.envelope.traceId, edgeId: "logout-member" } });
    const activity = logoutActivity({ admission, database, clock, lifecycle: service });
    activity.requestCancellation(admission.profileBinding.profileId);
    assert.equal(database.authority.runs.get(anchor.envelope.runId)?.pause?.state, "requested");
    requireLifecycleApplied(service.acknowledgePause({ commandId: randomUUID(), runId: anchor.envelope.runId,
      claim: { workerId: WORKER_ID, claimGeneration: anchor.claimGeneration } }));
    await activity.awaitCancellation();
    for (const run of [anchor, member].map(run => database.authority.runs.get(run.envelope.runId))) {
      assert.deepEqual([run?.lifecycle.state, run?.pause?.state, run?.cancelRequested], ["queued", "paused", undefined]);
    }
    assert.equal(database.authority.runs.get(member.envelope.runId)?.claimGeneration, 0);
  });

  it("keeps an awaited delegation resumable after a logout pauses its claimed child", async () => {
    const { root: compiled, modules } = childPolicyModules("cascade");
    const h = await executorWorld.executorHarness({ descriptor: compiled.descriptor, stores: plan1Stores });
    const { database, clock, path } = h.authority;
    const execution = canonicalChildExecution(h.deps, database, path, id => modules.find(module => module.descriptor.id === id)?.descriptor);
    const service = execution.lifecycle;
    const parent = execution.start(compiled.descriptor, { emplId: "10800000", text: "same", mode: "ok" }, { dryRun: false });
    assert.equal((await execution.step(parent, executorWorld.SIGNAL)).outcome.state, "yielded-delegation");
    const [child] = database.authority.runs.listChildren(parent.envelope.runId); assert.ok(child);
    const active = database.authority.runtimeConfig.get(); assert.ok(active);
    const runtimeConfig = { generation: active.generation, settingsRevision: active.settingsRevision,
      settingsFingerprint: active.settingsFingerprint, configFingerprint: active.configFingerprint };
    const owner = testWorkerLifetime(database, compiled.descriptor.id, 1);
    const claim = () => requireLifecycleApplied(service.claimNext({ commandId: randomUUID(), workflow: compiled.descriptor.id,
      workerId: owner.workerId, runtimeConfig }));
    const claimed = claim(); assert.equal(claimed.envelope.runId, child.envelope.runId);
    const admission = h.authority.profile.admission, activity = logoutActivity({ admission, database, clock, lifecycle: service });
    activity.requestCancellation(admission.profileBinding.profileId);
    requireLifecycleApplied(service.acknowledgePause({ commandId: randomUUID(), runId: child.envelope.runId,
      claim: { workerId: owner.workerId, claimGeneration: claimed.claimGeneration } }));
    await activity.awaitCancellation();
    for (const runId of [child.envelope.runId, parent.envelope.runId]) {
      const run = database.authority.runs.get(runId); assert.ok(run);
      assert.deepEqual([run.lifecycle.state, run.pause?.state, run.cancelRequested], ["queued", "paused", undefined]);
      requireLifecycleApplied(service.resumePaused({ commandId: randomUUID(), runId, expectedVersion: run.version }));
    }
    assert.equal(database.authority.dependencies.readiness(parent.envelope.runId, "join").state, "waiting");
    assert.equal(claim().envelope.runId, child.envelope.runId);
  });

  it("settles a claimed run's Relay cancel with the summary it was requested with", async () => {
    const { service, request, runtimeConfig } = await fixture();
    const run = runningRun(service, request, runtimeConfig);
    const requested = requireLifecycleApplied(service.transition({ commandId: randomUUID(), runId: run.envelope.runId,
      expectedVersion: run.version, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW, errorSummary: LOGOUT_CANCELLED } }));
    assert.equal(requested.lifecycle.state, "running");
    const settled = requireLifecycleApplied(service.terminalize({ kind: "cancelled", commandId: randomUUID(), runId: run.envelope.runId,
      expectedVersion: requested.version, claim: { workerId: WORKER_ID, claimGeneration: run.claimGeneration }, endedAt: LATER }, personLookupDescriptor));
    assert.deepEqual(settled.lifecycle, { state: "terminal", outcome: "cancelled", endedAt: LATER, errorSummary: LOGOUT_CANCELLED });
  });

  it("carries a Relay cancel's summary to cascaded members and the claimed anchor", async () => {
    const { service, request, runtimeConfig, database } = await fixture();
    const anchor = runningRun(service, { ...request, shape: "operation" }, runtimeConfig);
    const member = created(service, { ...request, commandId: randomUUID(), matchKey: "cascade-summary-member",
      descriptorVersion: personLookupDescriptor.version, contractFingerprint: personLookupDescriptor.contractFingerprint,
      shape: "operation-member", parent: { runId: anchor.envelope.runId, tracePrefix: anchor.envelope.traceId, edgeId: "summary-member" } });
    const requested = requireLifecycleApplied(service.transition({ commandId: randomUUID(), runId: anchor.envelope.runId,
      expectedVersion: anchor.version, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW, errorSummary: LOGOUT_CANCELLED } }));
    assert.deepEqual(database.authority.runs.get(member.envelope.runId)?.lifecycle,
      { state: "terminal", outcome: "cancelled", endedAt: NOW, errorSummary: LOGOUT_CANCELLED });
    const settled = requireLifecycleApplied(service.terminalize({ kind: "cancelled", commandId: randomUUID(), runId: anchor.envelope.runId,
      expectedVersion: requested.version, claim: { workerId: WORKER_ID, claimGeneration: anchor.claimGeneration }, endedAt: LATER }, personLookupDescriptor));
    assert.deepEqual(settled.lifecycle, { state: "terminal", outcome: "cancelled", endedAt: LATER, errorSummary: LOGOUT_CANCELLED });
  });

  it("#5 a generation advance refuses the next claim without invalidating the held claim", async () => {
    const { service, request, runtimeConfig, database, clock } = await fixture();
    const run = created(service, request);
    const queued = created(service, {
      ...request,
      commandId: "50000000-0000-4000-8000-000000000009",
      matchKey: "stale-runtime-queued",
    });
    const claim = service.claimNext({ commandId: UUID_5, workflow: WORKFLOW_ID, workerId: WORKER_ID, runtimeConfig });
    if (claim.state !== "applied") throw new Error("claim refused");
    database.authority.runtimeConfig.activate({ settingsRevision: 2, settingsFingerprint: HASH_A,
      configSnapshotId: CONFIG_SNAPSHOT.configSnapshotId, configFingerprint: CONFIG_SNAPSHOT.fingerprint,
      activatedAt: NOW });
    const before = database.getMeta().authorityGeneration;
    assert.deepEqual(service.claimNext({ commandId: "50000000-0000-4000-8000-000000000001",
      workflow: WORKFLOW_ID, workerId: WORKER_ID, runtimeConfig }),
    { state: "refused", refusal: { reason: "runtime-stale" } });
    assert.equal(database.getMeta().authorityGeneration, before);
    assert.deepEqual(service.read(run.envelope.runId), { state: "present", disposition: "live", run: claim.run });
    assert.deepEqual(service.read(queued.envelope.runId), { state: "present", disposition: "live", run: queued });
    clock.advanceWall(1000);
    const renewed = service.renewClaim({ commandId: "50000000-0000-4000-8000-000000000002",
      runId: run.envelope.runId, claim: { workerId: WORKER_ID, claimGeneration: 1 } });
    assert.equal(renewed.state, "applied");
  });

  it("#6/#7 requires the claim fence, preserves its attempt, and rejects the released owner", async () => {
    const { service, request, runtimeConfig, database } = await fixture();
    const run = created(service, request);
    const claim = service.claimNext({
      commandId: "83000000-0000-4000-8000-000000000001",
      workflow: WORKFLOW_ID,
      workerId: WORKER_ID,
      runtimeConfig,
    });
    if (claim.state !== "applied") throw new Error("claim refused");
    const beforeLive = database.getMeta().authorityGeneration;
    assert.deepEqual(service.requeue({
      commandId: "83000000-0000-4000-8000-000000000002",
      runId: run.envelope.runId,
      expectedVersion: claim.run.version,
      cause: "recovery",
    }), { state: "refused", refusal: { reason: "illegal-transition", from: "claimed", to: "queued", message: "a claimed run requires its claim fence" } });
    assert.equal(database.getMeta().authorityGeneration, beforeLive);
    const requeued = service.requeue({
      commandId: "83000000-0000-4000-8000-000000000003",
      runId: run.envelope.runId,
      expectedVersion: claim.run.version,
      cause: "recovery",
      claim: { workerId: WORKER_ID, claimGeneration: claim.run.claimGeneration },
    });
    assert.equal(requeued.state, "applied");
    if (requeued.state !== "applied") throw new Error("owned claim did not requeue");
    assert.equal(requeued.run.lifecycle.state, "queued");
    assert.equal(requeued.run.envelope.attempt, run.envelope.attempt);
    assert.equal(requeued.run.claimGeneration, claim.run.claimGeneration);
    assert.equal(requeued.run.version, claim.run.version + 1);
    const zombieClaim = { workerId: WORKER_ID, claimGeneration: claim.run.claimGeneration };
    assert.deepEqual(service.renewClaim({
      commandId: "83000000-0000-4000-8000-000000000004",
      runId: run.envelope.runId,
      claim: zombieClaim,
    }), { state: "refused", refusal: { reason: "lost" } });
    assert.deepEqual(service.workerTransition({
      commandId: "83000000-0000-4000-8000-000000000005",
      runId: run.envelope.runId,
      claim: zombieClaim,
      lifecycle: { state: "validating", workerId: WORKER_ID, claimedAt: NOW, heartbeatAt: NOW },
    }), { state: "refused", refusal: { reason: "lost" } });
    assert.throws(() => service.terminalize(
      failureTerminalRequest(claim.run, "83000000-0000-4000-8000-000000000006"),
      personLookupDescriptor,
    ), isOwnerLost);
  });

  it("re-enqueues a resolved gate at its durable continuation node", async () => {
    const { service, request, runtimeConfig } = await fixture();
    const running = runningRun(service, request, runtimeConfig);
    const parked = service.workerTransition({
      commandId: "83000000-0000-4000-8000-000000000007",
      runId: running.envelope.runId,
      claim: { workerId: WORKER_ID, claimGeneration: 1 },
      lifecycle: {
        state: "parked-gate",
        gateId: GATE_RESULT.gateId,
        parkedAt: NOW,
        resumeAt: "crm-dates",
      },
    });
    assert.equal(parked.state, "applied");
    if (parked.state !== "applied") throw new Error("gate park refused");

    const resumed = service.transition({
      commandId: "83000000-0000-4000-8000-000000000008",
      runId: running.envelope.runId,
      expectedVersion: parked.run.version,
      lifecycle: { state: "queued" },
    });

    assert.equal(resumed.state, "applied");
    if (resumed.state !== "applied") throw new Error("gate resume refused");
    assert.equal(resumed.run.envelope.startAt, "crm-dates");
  });

  it("refuses queued metadata that gate resolution cannot preserve", async () => {
    const { service, request, runtimeConfig, database } = await fixture();
    const running = runningRun(service, request, runtimeConfig);
    const parked = service.workerTransition({
      commandId: "83000000-0000-4000-8000-000000000015",
      runId: running.envelope.runId,
      claim: { workerId: WORKER_ID, claimGeneration: 1 },
      lifecycle: {
        state: "parked-gate",
        gateId: GATE_RESULT.gateId,
        parkedAt: NOW,
        resumeAt: "crm-dates",
      },
    });
    assert.equal(parked.state, "applied");
    if (parked.state !== "applied") throw new Error("gate park refused");
    const generation = database.getMeta().authorityGeneration;

    assert.deepEqual(service.transition({
      commandId: "83000000-0000-4000-8000-000000000016",
      runId: running.envelope.runId,
      expectedVersion: parked.run.version,
      lifecycle: { state: "queued", requeuedFrom: "recovery", notBefore: LATER },
    }), {
      state: "refused",
      refusal: {
        reason: "illegal-transition",
        from: "parked-gate",
        to: "queued",
        message: "gate resolution cannot add queued metadata",
      },
    });
    assert.equal(database.getMeta().authorityGeneration, generation);
    assert.deepEqual(service.read(running.envelope.runId), {
      state: "present",
      disposition: "live",
      run: parked.run,
    });
  });

  it("refuses to re-enqueue a parked write without a resolution continuation", async () => {
    const { service, request, runtimeConfig, database } = await fixture();
    const running = runningRun(service, request, runtimeConfig);
    const intent = parkedWriteIntent(database, running, {
      writeIntentId: "83000000-0000-4000-8000-000000000097", code: "operator-required", message: "check whether the external write landed",
    });
    const parked = service.workerTransition({
      commandId: "83000000-0000-4000-8000-000000000013",
      runId: running.envelope.runId,
      claim: { workerId: WORKER_ID, claimGeneration: 1 },
      lifecycle: {
        state: "parked-write",
        writeIntentId: intent.writeIntentId,
        intentGeneration: intent.generation,
        parkedAt: NOW,
        code: "operator-required",
        message: "check whether the external write landed",
      },
    });
    assert.equal(parked.state, "applied");
    if (parked.state !== "applied") throw new Error("write park refused");
    const generation = database.getMeta().authorityGeneration;

    assert.deepEqual(service.transition({
      commandId: "83000000-0000-4000-8000-000000000014",
      runId: running.envelope.runId,
      expectedVersion: parked.run.version,
      lifecycle: { state: "queued" },
    }), {
      state: "refused",
      refusal: {
        reason: "illegal-transition",
        from: "parked-write",
        to: "queued",
        message: "write resolution requires its continuation node",
      },
    });
    assert.equal(database.getMeta().authorityGeneration, generation);
    assert.deepEqual(service.read(running.envelope.runId), {
      state: "present",
      disposition: "live",
      run: parked.run,
    });
  });
});
