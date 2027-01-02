import { FICTIONAL_PERSON } from "../../../support/fixtures/person-lookup-presentation.js";
import { createDashboardStreamHub } from "../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { DatabaseSync } from "node:sqlite";
import { RuntimeAlreadyRunningError, RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { createOperatorQueueProjection } from "../../../../src/backend/app/composition/dashboard/operator-projection.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { admitFixtureSlot } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { reconcileStartupCrash } from "../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";
import { randomUUID } from "node:crypto";
import { default as assert } from "node:assert/strict";
import { afterAll, it } from "vitest";
import { createRuntimePreflightRunners } from "../../../../src/backend/app/preflight/runtime-runners.js";
import { createDashboardCommandService } from "../../../../src/backend/runs/commands/command-service.js";
import { createOperatorCommandIngress } from "../../../../src/backend/runs/commands/operator-command-ingress.js";
import { SETTINGS_SCHEMA_HASH, deriveSettingsPatchFingerprint } from "../../../../src/models/config/settings.js";
import { type RuntimeCapability } from "../../../../src/models/preflight/preflight-contract.js";
import { deriveBulkChildCommand } from "../../../../src/rules/commands/command-groups.js";
import { StartCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { PreflightAdmissionRefusal, PreflightEvidenceExpiredError } from "../../../../src/rules/preflight/preflight-admission.js";
import { PreflightRunnerTimeoutError } from "../../../../src/models/preflight/preflight.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import { fixtureDuoSigningSource } from "../../../support/helpers/browser/duo-signing.js";
import { createRuntimeAdmissionFixture } from "../../../support/helpers/backend/runtime-admission-fixture.js";

const { harness, dispose, close } = createRuntimeAdmissionFixture();
afterAll(close);

function startAfterCrash(h: Awaited<ReturnType<typeof harness>>, database = h.database) {
  const { machine, admission } = h.profile;
  const lock = admission.lifetime;
  assert.ok(lock instanceof RuntimeLifetimeLock);
  reconcileStartupCrash({ machine, admission, database, lifecycle: h.lifecycle, clock: h.clock, lock });
}
const signal = (): AbortSignal => new AbortController().signal;

it("invalidates a reviewed start when the profile loses its last ready Duo key", async () => {
  try {
    let ready = true;
    const duo = fixtureDuoSigningSource({ credentials: () => ready ? [
      { credentialId: "fixture-key", rpId: "duosecurity.com", transport: "usb", isResidentCredential: false },
    ] : [] });
    const h = await harness((runners, input) => {
      const detector = createRuntimePreflightRunners(input).find(runner => runner.check === "browser.duo-key");
      assert.ok(detector);
      return runners.map(runner => runner.check === detector.check ? detector : runner);
    }, duo);
    if (h.plans.prepare === undefined) throw new Error("fixture preparation is missing");
    await h.plans.prepare(h.ingress, signal());
    const plan = h.plans.plan(h.ingress);
    const scope = h.preflight.currentScope(personLookupDescriptor.id);
    assert.equal(h.preflight.admission.read(scope).results.find(result => result.check === "browser.duo-key")?.status, "pass");

    ready = false;
    assert.throws(() => h.preflight.admission.read(scope), PreflightAdmissionRefusal);
    const denied = await h.service.submit(h.command(plan));
    assert.equal(denied.state, "rejected");
    assert.equal(h.capacityCalls, 0);
    assert.deepEqual(h.database.authority.runs.listByWorkflow(personLookupDescriptor.id), []);
    assert.equal(h.preflight.admission.read(scope).results.find(result => result.check === "browser.duo-key")?.status, "fail");
  } finally { await dispose(); }
});

for (const delayMs of [60_000, 300_000]) it(`Start refreshes readiness through the command service after ${delayMs}ms`, async () => {
  try {
    const h = await harness(); await h.plans.prepare?.(h.ingress, signal());
    const plan = h.plans.plan(h.ingress), command = h.command(plan), probes = h.probes.length;
    h.clock.advanceWall(delayMs); h.clock.advanceMonotonic(delayMs);
    assert.equal((await h.service.submit(command)).state, "applied");
    assert.deepEqual(new Set(h.probes.slice(probes)), new Set(h.probes.slice(0, probes)), "Start repeats every required Preview detector");
    assert.ok(h.probes.length > probes);
    assert.equal(h.database.authority.startPlans.get(plan.startPlanId)?.version, plan.expectedVersion + 1);
    assert.equal(h.database.authority.startPlans.get(plan.startPlanId)?.consumedBy?.commandId, command.commandId);
    assert.equal(h.database.authority.runs.listByWorkflow(plan.workflowId).length, 1);
    assert.equal(h.database.authority.runSessions.listByWorkflow(plan.workflowId).length, 1);
    assert.equal(h.publications, 1); assert.equal(h.projections, 1); assert.equal(h.capacityCalls, 1);
    h.faults.add("endpoint.ucpath.prod"); const settledProbes = h.probes.length;
    assert.equal((await h.service.submit(command)).state, "already-applied");
    assert.equal(h.probes.length, settledProbes); assert.equal(h.publications, 1); assert.equal(h.projections, 1);
    assert.equal(h.database.authority.runs.listByWorkflow(plan.workflowId).length, 1);
    await assert.rejects(h.service.submit({ ...command, requestedAt: h.clock.now().toISOString() }),
      /command id 99999999-9999-4999-8999-999999999999 was reused with different content/u);
    assert.equal(h.probes.length, settledProbes);
  } finally { await dispose(); }
});

async function expiredLaunch() {
  const h = await harness();
  await h.plans.prepare?.(h.ingress, signal());
  const plan = h.plans.plan(h.ingress);
  const start = StartCommandRequestSchema.parse(h.command(plan));
  const { authority } = h.database;
  const result = await h.service.submit(start);
  assert.ok(result.state === "applied");
  const [queued] = authority.runs.listByWorkflow(plan.workflowId);
  assert.ok(queued?.lifecycle.state === "queued");
  const roster = h.database.withAuthorityTransaction(repositories => [admitFixtureSlot(repositories, plan.workflowId, 1, h.clock.now().toISOString())]);
  RunRecordService.failedLaunchPort(h.lifecycle)({ submitted: { request: start, result }, candidates: [queued], checks: [], roster, reason: "ready-timeout" });
  const runId = queued.envelope.runId;
  const source = authority.runs.get(runId);
  assert.ok(source?.lifecycle.state === "terminal" && source.lifecycle.launchFailure);
  const scope = h.preflight.runScope(source.envelope);
  assert.doesNotThrow(() => h.preflight.admission.assertReady(scope));
  const advance = () => {
    h.clock.advanceWall(60_001);
    h.clock.advanceMonotonic(60_001);
  };
  advance();
  assert.throws(() => h.preflight.admission.assertReady(scope), PreflightEvidenceExpiredError);
  return { h, plan, authority, runId, source, advance };
}

it("prepares expired failed-launch Retry once and preserves refusal, source, and successor evidence", async () => {
  try {
    const { h, plan, authority, runId, source, advance } = await expiredLaunch();
    const retry = () => ({ commandId: randomUUID(), requestedAt: h.clock.now().toISOString(), requestedBy: "local-operator",
      source: "run-detail", family: "run", type: "retry", target: { runId, expectedVersion: source.version } });
    const denied = retry(), initialProbes = h.probes.length;
    const initialCapacity = h.capacityCalls;
    const initialPublications = h.publications;
    const direct = retry();
    const expired = h.service.execute(direct);
    assert.ok(expired.state === "rejected" && expired.code === "capability-unavailable");
    assert.deepEqual(authority.commandAudits.findByCommand(direct.commandId)?.result, expired);
    assert.deepEqual(authority.runs.listByWorkflow(plan.workflowId), [source]);
    assert.equal(h.probes.length, initialProbes);
    assert.equal(h.capacityCalls, initialCapacity);
    assert.equal(h.publications, initialPublications);
    assert.deepEqual(authority.writeIntents.listByRun(runId), []);
    h.faults.add("endpoint.ucpath.prod");
    const refusal = await h.service.submit(denied);
    assert.ok(refusal.state === "rejected" && refusal.code === "capability-unavailable");
    assert.ok(h.probes.slice(initialProbes).includes("endpoint.ucpath.prod"));
    assert.deepEqual(authority.commandAudits.findByCommand(denied.commandId)?.result, refusal);
    assert.deepEqual(authority.runs.listByWorkflow(plan.workflowId), [source]);
    assert.equal(h.capacityCalls, initialCapacity);
    assert.equal(h.publications, initialPublications);
    assert.deepEqual(authority.writeIntents.listByRun(runId), []);
    h.faults.clear();
    const blockedProbes = h.probes.length;
    assert.deepEqual(await h.service.submit(denied), refusal);
    assert.equal(h.probes.length, blockedProbes);
    advance();
    const permitted = retry(), competing = retry();
    const secondService = createDashboardCommandService({ kernel: h.kernel, projection: { ingestAuthority: () => undefined,
      refreshRun: () => { throw new Error("unexpected per-run refresh"); } } });
    const attempts = await Promise.all([h.service.submit(permitted), secondService.submit(permitted), secondService.submit(competing)]);
    assert.deepEqual(attempts.map(value => value.state), ["applied", "already-applied", "rejected"]);
    assert.deepEqual(h.probes.slice(blockedProbes).sort(), h.probes.slice(initialProbes, blockedProbes).sort());
    assert.equal(h.capacityCalls, initialCapacity + 1);
    assert.equal(h.publications, initialPublications + 1);
    assert.deepEqual(h.service.execute(direct), expired);
    const successors = authority.runs.listByWorkflow(plan.workflowId).filter(run => run.envelope.retryOf === runId);
    assert.equal(successors.length, 1);
    const [next] = successors;
    assert.ok(next?.lifecycle.state === "queued");
    assert.equal(next.envelope.attempt, source.envelope.attempt + 1);
    assert.equal(next.envelope.configSnapshotId, source.envelope.configSnapshotId);
    assert.equal(next.envelope.configFingerprint, source.envelope.configFingerprint);
    assert.equal(next.sessionId, source.sessionId);
    assert.deepEqual(authority.runs.get(runId), source);
    assert.deepEqual(authority.writeIntents.listByRun(next.envelope.runId), []);
    advance();
    const settledProbes = h.probes.length;
    assert.equal((await secondService.submit(permitted)).state, "already-applied");
    assert.equal(h.probes.length, settledProbes);
  } finally { await dispose(); }
});

it("refreshes expired failed-launch Bulk Retry readiness and replays children under their accepted parents", async () => {
  try {
    const { h, plan, authority, runId, source, advance } = await expiredLaunch();
    const unexpectedAnswer = (): never => { throw new Error("Bulk Retry must not resolve a gate answer"); };
    const ingress = createOperatorCommandIngress({ clock: h.clock, journal: authority.commands, protectedCommandAcceptedAt: () => undefined,
      bulkAcceptances: { withTransaction: work => h.database.withAuthorityTransaction(repos => work({ get: repos.commands.getBulk, insert: repos.commands.acceptBulk })) },
      resolveIdentityGateAnswer: unexpectedAnswer, resolveGateArmAnswer: unexpectedAnswer });
    const target = { runId, expectedVersion: source.version };
    const bulk = (bulkCommandId = randomUUID()) => ({ commandId: bulkCommandId, bulkCommandId, family: "run", type: "retry",
      requestedAt: h.clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard", mode: "best-effort", targets: [target] });
    const submit = (request: ReturnType<typeof bulk>) => ingress.executeBulk(request, accepted => h.service.executeBulk(accepted));

    const blocked = bulk(), initialProbes = h.probes.length, initialPublications = h.publications;
    h.faults.add("endpoint.ucpath.prod");
    const refused = await submit(blocked);
    assert.ok(refused.state === "vector");
    const [denial] = refused.results;
    assert.ok(denial?.outcome === "refused" && denial.code === "capability-unavailable");
    assert.equal(authority.commands.parentId(denial.commandId), blocked.bulkCommandId);
    assert.deepEqual(authority.commands.getBulk(blocked.bulkCommandId)?.request, blocked);
    const refusedAudit = authority.commandAudits.findByCommand(denial.commandId)?.result;
    assert.ok(refusedAudit?.state === "rejected" && refusedAudit.code === denial.code);
    assert.ok(h.probes.slice(initialProbes).includes("endpoint.ucpath.prod"));
    assert.deepEqual(authority.runs.listByWorkflow(plan.workflowId), [source]);

    advance();
    h.faults.clear();
    const refusedProbes = h.probes.length;
    assert.deepEqual(await submit(blocked), refused);
    assert.equal(h.probes.length, refusedProbes);
    assert.equal(h.publications, initialPublications);
    const healthy = bulk();
    const applied = await submit(healthy);
    assert.ok(applied.state === "vector");
    const [first] = applied.results;
    assert.ok(first?.outcome === "applied" && !first.replayed);
    assert.ok(h.probes.slice(refusedProbes).includes("endpoint.ucpath.prod"));
    const accepted = authority.commands.getBulk(healthy.bulkCommandId);
    assert.deepEqual(accepted?.request, healthy);
    assert.ok(accepted);
    const child = deriveBulkChildCommand(accepted.request, target);
    assert.equal(first.commandId, child.commandId);
    assert.equal(authority.commands.parentId(child.commandId), healthy.bulkCommandId);
    assert.deepEqual(authority.commands.listBulkChildren(healthy.bulkCommandId).map(row => row.request), [child]);
    const appliedAudit = authority.commandAudits.findByCommand(child.commandId);
    assert.ok(appliedAudit?.result.state === "applied");
    const afterRetry = authority.runs.listByWorkflow(plan.workflowId);
    assert.equal(afterRetry.length, 2);
    const successor = afterRetry.find(run => run.envelope.retryOf === runId);
    assert.ok(successor?.lifecycle.state === "queued");
    assert.equal(successor.envelope.attempt, source.envelope.attempt + 1);
    assert.equal(successor.sessionId, source.sessionId);
    assert.equal(successor.envelope.configSnapshotId, source.envelope.configSnapshotId);
    assert.deepEqual(authority.runs.get(runId), source);
    const settledProbes = h.probes.length;
    advance();
    const replay = await submit(healthy);
    assert.ok(replay.state === "vector");
    const [again] = replay.results;
    assert.ok(again?.outcome === "applied" && again.replayed);
    assert.equal(again.commandId, child.commandId);
    assert.deepEqual(authority.commands.getBulk(healthy.bulkCommandId), accepted);
    assert.deepEqual(authority.commandAudits.findByCommand(child.commandId), appliedAudit);
    assert.equal(h.probes.length, settledProbes);
    assert.equal(h.publications, initialPublications + 1);
    assert.deepEqual(authority.runs.listByWorkflow(plan.workflowId), afterRetry);
    assert.deepEqual(afterRetry.flatMap(run => authority.writeIntents.listByRun(run.envelope.runId)), []);
  } finally { await dispose(); }
});

for (const fault of ["unhealthy", "throw", "missing", "timeout"] as const) it(`Start freshly refuses a ${fault} detector immediately after Preview and replays without probes`, async () => {
  let armed = false, prepareError: unknown;
  let timeout: PreflightRunnerTimeoutError | undefined;
  try {
    const h = await harness(runners => {
      if (armed && fault === "missing") return runners.filter(runner => runner.check !== "browser.assets");
      return runners.map(runner => runner.check !== "endpoint.ucpath.prod" ? runner : { ...runner, async run(context) {
        if (armed && fault === "throw") throw new Error("controlled Start detector failure");
        if (armed && fault === "timeout") { timeout = new PreflightRunnerTimeoutError(runner.check, context.timeoutMs); throw timeout; }
        return runner.run(context);
      } });
    });
    await h.plans.prepare?.(h.ingress, signal()); const plan = h.plans.plan(h.ingress), command = h.command(plan);
    armed = true; if (fault === "unhealthy") h.faults.add("endpoint.ucpath.prod");
    const admission = fault === "missing" ? h.freshPreflight().admission : h.preflight.admission;
    const service = h.serviceWithKernel(h.kernelWithDependencies({ preflight: { ...h.preflight.admission, async prepare(scope, operationSignal) {
      try { return await admission.prepare(scope, operationSignal); } catch (error) { prepareError = error; throw error; }
    } } }));
    const result = await service.submit(command);
    assert.equal(result.state, "rejected");
    if (result.state === "rejected") {
      assert.equal(result.code, fault === "unhealthy" ? "RUN_START_READINESS_BLOCKED" : fault === "timeout" ? "PREFLIGHT_TIMEOUT" : "RUN_START_READINESS_UNAVAILABLE");
      if (fault === "missing") {
        assert.ok(prepareError instanceof Error);
        assert.match(prepareError.message, /no runner for selected checks: browser\.assets/u);
      }
      if (fault === "timeout") {
        assert.ok(prepareError instanceof PreflightAdmissionRefusal);
        assert.equal(prepareError.cause, timeout, "the refused detector preserves its original timeout cause");
      }
    }
    assert.deepEqual(h.database.authority.commandAudits.findByCommand(command.commandId)?.result, result);
    assert.equal(h.database.authority.startPlans.get(plan.startPlanId)?.consumedBy, undefined);
    assert.equal(h.database.authority.runs.listByWorkflow(plan.workflowId).length, 0);
    assert.equal(h.database.authority.runSessions.listByWorkflow(plan.workflowId).length, 0);
    assert.equal(h.publications, 0); assert.equal(h.projections, 0); assert.equal(h.capacityCalls, 0);
    const probes = h.probes.length;
    armed = false; h.faults.clear();
    assert.deepEqual(await service.submit(command), result);
    await assert.rejects(service.submit({ ...command, source: "other-source" }),
      /command id 99999999-9999-4999-8999-999999999999 was reused with different content/u);
    assert.equal(h.probes.length, probes); assert.equal(h.publications, 0); assert.equal(h.capacityCalls, 0);
  } finally { await dispose(); }
});

for (const reason of ["stale", "observation-changed", "unavailable", "scope-mismatch"] as const) it(`Start maps typed ${reason} admission refusal without enqueue effects`, async () => {
  try {
    const h = await harness(); await h.plans.prepare?.(h.ingress, signal());
    const plan = h.plans.plan(h.ingress), command = h.command(plan);
    const service = h.serviceWithKernel(h.kernelWithDependencies({ preflight: { ...h.preflight.admission,
      async prepare() { throw new PreflightAdmissionRefusal(reason, "PRIVATE_TYPED_REFUSAL"); } } }));
    const reply = await service.submit(command);
    assert.equal(reply.state, "rejected");
    if (reply.state === "rejected") {
      assert.equal(reply.code, reason === "stale" || reason === "observation-changed" ? "RUN_START_READINESS_CHANGED" : "RUN_START_READINESS_UNAVAILABLE");
      assert.equal(reply.message, "PRIVATE_TYPED_REFUSAL");
    }
    assert.deepEqual(h.database.authority.commandAudits.findByCommand(command.commandId)?.result, reply);
    assert.equal(h.database.authority.startPlans.get(plan.startPlanId)?.consumedBy, undefined);
    assert.equal(h.database.authority.runs.listByWorkflow(plan.workflowId).length, 0);
    assert.equal(h.publications, 0); assert.equal(h.capacityCalls, 0);
  } finally { await dispose(); }
});

it("overlapping service Starts consume a retained plan once", async () => {
  try {
    const h = await harness(); await h.plans.prepare?.(h.ingress, signal());
    const plan = h.plans.plan(h.ingress), command = h.command(plan);
    let projections = 0;
    const service = createDashboardCommandService({ kernel: h.kernel, projection: { ingestAuthority: () => { projections++; },
      refreshRun: () => { throw new Error("unexpected projection"); } } });
    const probes = h.probes.length;
    const results = await Promise.all([service.submit(command), service.submit(command),
      service.submit({ ...command, commandId: randomUUID() })]);
    assert.deepEqual(results.slice(0, 2).map(result => result.state), ["applied", "already-applied"]);
    assert.ok(results[2].state === "rejected" || results[2].state === "conflict");
    assert.equal(h.database.authority.startPlans.get(plan.startPlanId)?.version, plan.expectedVersion + 1);
    assert.equal(h.database.authority.runs.listByWorkflow(plan.workflowId).length, 1);
    assert.equal(h.database.authority.runSessions.listByWorkflow(plan.workflowId).length, 1);
    assert.equal(h.publications, 1); assert.equal(projections, 1);
    assert.equal(h.probes.length, probes * 2, "only the first command prepares; exact replay and spent-plan refusal do not probe");
  } finally { await dispose(); }
});

for (const change of ["settings", "protected-revision"] as const) it(`Start refuses ${change} changed while readiness preparation awaits`, async () => {
  let armed = false, release: () => void = () => undefined, completed: Promise<unknown> | undefined;
  let entered: () => void = () => undefined, detectorSignal: AbortSignal | undefined;
  const preview = new AbortController();
  const reached = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  try {
    const h = await harness(runners => runners.map(runner => runner.check !== "endpoint.ucpath.prod" ? runner : { ...runner, async run(context) {
      if (armed) { detectorSignal = context.signal; entered(); await held; }
      return runner.run(context);
    } }));
    await h.plans.prepare?.(h.ingress, preview.signal); const plan = h.plans.plan(h.ingress), command = h.command(plan);
    armed = true; const operation = h.service.submit(command); completed = operation;
    await reached;
    assert.equal(h.authorityDepth, 0, "no kernel authority transaction spans the detector await");
    assert.ok(detectorSignal);
    assert.notEqual(detectorSignal, preview.signal);
    preview.abort(new Error("Preview request disconnected after dispatch"));
    assert.equal(detectorSignal.aborted, false, "the admitted operation owns its detector signal");
    assert.ok(h.database.authority.commands.get(command.commandId), "admission commits before detector awaits");
    assert.equal(h.database.authority.startPlans.get(plan.startPlanId)?.consumedBy, undefined);
    if (change === "protected-revision") h.changeProtected();
    else {
      const patch = { "browser.headless": { set: false } };
      assert.equal(h.kernel.execute({ commandId: randomUUID(), requestedAt: h.clock.now().toISOString(), requestedBy: "local-operator",
        source: "settings-surface", family: "settings", type: "apply-settings", target: { expectedRevision: 1 },
        payload: { patch, patchFingerprint: deriveSettingsPatchFingerprint(patch), settingsSchemaHash: SETTINGS_SCHEMA_HASH } }).state, "applied");
    }
    release(); const result = await operation;
    assert.equal(result.state, "rejected");
    assert.equal(h.database.authority.startPlans.get(plan.startPlanId)?.consumedBy, undefined);
    assert.equal(h.database.authority.runs.listByWorkflow(plan.workflowId).length, 0);
    assert.equal(h.database.authority.runSessions.listByWorkflow(plan.workflowId).length, 0);
    assert.equal(h.publications, 0); assert.equal(h.capacityCalls, 0);
  } finally { release(); await completed; await dispose(); }
});

for (const change of ["profile", "assistant-grant-expiry", "stale-apply"] as const) it(`Start revalidates ${change} after awaited readiness before effects`, async () => {
  let armed = false, current = true, release: () => void = () => undefined, completed: Promise<unknown> | undefined;
  let entered: () => void = () => undefined;
  const reached = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  let hub: ReturnType<typeof createDashboardStreamHub> | undefined;
  const expired = new Error(`controlled ${change} authority expired`);
  try {
    const h = await harness(runners => runners.map(runner => runner.check !== "endpoint.ucpath.prod" ? runner : { ...runner, async run(context) {
      if (armed) { entered(); await held; }
      return runner.run(context);
    } }));
    const expiresAt = h.clock.now().getTime() + 1_000;
    const kernel = h.kernelWithDependencies({
      authority: { withAuthorityTransaction: work => h.database.withAuthorityTransaction(repositories => {
        if (change === "profile" && !current) throw expired;
        const result = work(repositories);
        if (change === "profile" && !current) throw expired;
        return result;
      }) },
      assistantRevalidate: () => { if (change === "assistant-grant-expiry" && h.clock.now().getTime() >= expiresAt) throw expired; },
    });
    let capacity = 0;
    const service = createDashboardCommandService({ kernel,
      projection: { ingestAuthority: () => { throw new Error("refused Start must not project"); }, refreshRun: () => { throw new Error("unexpected projection"); } },
      startWorkerCapacity: { workflowOf: () => h.ingress.workflowId, ensure: async () => { capacity++; },
        queuedWorkflows: () => [], ensureContinuation: async () => { throw new Error("unexpected continuation capacity"); }, detach: () => { throw new Error("a refused Start detaches no worker startup"); }, startupPending: () => false } });
    await h.plans.prepare?.(h.ingress, signal()); const plan = h.plans.plan(h.ingress), command = h.command(plan);
    const queue = createOperatorQueueProjection({
      database: h.database, reader: h.lifecycle, stateRoot: h.stateRoot, clock: h.clock, appVersion: "0.1.0",
      descriptors: { resolve: () => personLookupDescriptor }, descriptorSetHash: personLookupDescriptor.contractFingerprint,
      ledger: createTransactionHistory(h.database.authority),
    });
    queue.rebuildFromAuthority();
    hub = createDashboardStreamHub({ projection: queue, backfillGaps: { detected: () => assert.fail("unexpected gap") } });
    const connection = await hub.connect({ day: h.clock.todayLocal() });
    const initial = connection.initial.find(event => event.type === "snapshot");
    assert.ok(initial?.type === "snapshot");
    assert.equal(initial.payload.failedStarts, undefined);
    const publications: string[] = [];
    const unsubscribe = queue.onChange(change => publications.push(change.kind));
    armed = true;
    const operation = service.submit(command).catch((error: unknown) => error); completed = operation;
    await reached;
    const lock = h.profile.admission.lifetime;
    assert.ok(lock instanceof RuntimeLifetimeLock);
    await assert.rejects(RuntimeLifetimeLock.acquire(lock.port), RuntimeAlreadyRunningError);
    assert.equal(h.database.authority.commandAudits.findByCommand(command.commandId), undefined);
    assert.ok(h.database.authority.commands.get(command.commandId));
    if (change === "stale-apply") startAfterCrash(h);
    current = false;
    h.clock.advanceWall(1_000);
    h.clock.advanceMonotonic(1_000);
    release(); const error = await operation;
    if (change === "profile") {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, [expired, expired], "original authority failure and failed settlement are both preserved");
      assert.equal(error.cause, expired);
    } else if (change === "stale-apply") {
      assert.ok(error instanceof Error);
      assert.match(error.message, /canonical-run-command-scope-unavailable/u);
    } else assert.equal(error, expired);
    assert.equal(h.database.authority.commands.get(command.commandId)?.commandId, command.commandId);
    if (change !== "stale-apply") {
      const unregistered = { ...command, commandId: randomUUID() };
      await assert.rejects(kernel.executeStart(unregistered), expired);
      assert.equal(h.database.authority.commands.get(unregistered.commandId), undefined);
    }
    const audit = () => h.database.authority.commandAudits.findByCommand(command.commandId);
    if (change === "profile") assert.equal(audit(), undefined);
    else assert.equal(audit()?.result.state, "rejected");
    current = true;
    if (change !== "profile") queue.ingestAuthority();
    startAfterCrash(h);
    const recorded = audit();
    assert.ok(recorded?.result.state === "rejected");
    assert.equal(recorded.result.code, "RUN_START_FAILED");
    startAfterCrash(h);
    assert.deepEqual(audit(), recorded);
    assert.deepEqual(h.kernel.execute(command), recorded.result);
    assert.deepEqual(await h.kernel.executeStart(command), recorded.result);
    queue.ingestAuthority();
    queue.ingestAuthority();
    assert.deepEqual(publications, ["snapshot"]);
    unsubscribe();
    const update = await connection.next();
    assert.ok(update?.type === "snapshot");
    const day = update.payload;
    assert.deepEqual(day.queueSurfaces, []);
    assert.deepEqual(day.failedStarts, [{ commandId: command.commandId, workflowId: plan.workflowId, status: "failed",
      people: plan.planned.map(person => person.title) }]);
    assert.deepEqual(day.statusCounts, [{ status: "failed", count: 1 }]);
    assert.equal(queue.buildDashboardDayWire("2026-09-18").failedStarts, undefined);
    assert.equal(h.database.authority.startPlans.get(plan.startPlanId)?.consumedBy, undefined);
    assert.equal(h.database.authority.runs.listByWorkflow(plan.workflowId).length, 0);
    assert.equal(h.database.authority.runSessions.listByWorkflow(plan.workflowId).length, 0);
    assert.equal(h.publications, 0);
    assert.equal(capacity, 0);
  } finally {
    hub?.close();
    release();
    await completed;
    await dispose();
  }
});

it.each(["lost reply", "rollback", "busy settlement"] as const)("keeps a multi-person Start consistent after %s", async fault => {
  try {
    const h = await harness();
    const ingress = { ...h.ingress, submissions: [...h.ingress.submissions, { emplId: FICTIONAL_PERSON.eid }] };
    await h.plans.prepare?.(ingress, signal());
    const plan = h.plans.plan(ingress);
    const command = h.command(plan);
    using peer = new DatabaseSync(h.profile.path);
    let injected = false;
    const kernel = h.kernelWithDependencies({ authority: { withAuthorityTransaction: work => {
      if (injected && fault === "busy settlement") peer.exec("BEGIN IMMEDIATE");
      const result = h.database.withAuthorityTransaction(repositories => {
        const value = work(repositories);
        if (injected || repositories.commandAudits.findByCommand(command.commandId)?.result.state !== "applied") return value;
        injected = true;
        if (fault !== "lost reply") throw new Error("synthetic rollback");
        return value;
      });
      if (injected && fault === "lost reply") throw new Error("synthetic lost reply");
      return result;
    } } });
    await assert.rejects(kernel.executeStart(command));
    assert.ok(injected);
    if (fault === "busy settlement") {
      peer.exec("ROLLBACK");
      assert.equal(h.database.authority.commandAudits.findByCommand(command.commandId), undefined);
      using reopened = AuthorityDatabase.open({ path: h.profile.path, busyTimeoutMs: 250, migrationOwner: "preflight-test" }, { clock: h.clock });
      startAfterCrash(h, reopened);
    }
    startAfterCrash(h);
    const applied = fault === "lost reply";
    const audit = h.database.authority.commandAudits.findByCommand(command.commandId);
    assert.equal(audit?.result.state, applied ? "applied" : "rejected");
    assert.equal(h.database.authority.startPlans.get(plan.startPlanId)?.consumedBy !== undefined, applied);
    assert.equal(h.database.authority.runs.listByWorkflow(plan.workflowId).length, applied ? 2 : 0);
    assert.equal(h.database.authority.runSessions.listByWorkflow(plan.workflowId).length, applied ? 1 : 0);
    assert.equal(h.kernel.execute(command).state, applied ? "already-applied" : "rejected");
  } finally { await dispose(); }
});

it("real plan/kernel/lifecycle admits healthy work and exact replay stays read-only after a fault", async () => {
try {

  const h = await harness(); await h.plans.prepare?.(h.ingress, signal());
  const plan = h.plans.plan(h.ingress); const command = h.command(plan);
  assert.equal(h.kernel.execute(command).state, "applied");
  assert.equal(h.publications, 1); assert.equal(h.database.authority.runs.listByWorkflow(plan.workflowId).length, 1);
  startAfterCrash(h);
  assert.equal(h.database.authority.commandAudits.findByCommand(command.commandId)?.result.state, "applied");
  h.faults.add("endpoint.ucpath.prod");
  await h.preflight.admission.prepare(h.preflight.currentScope(plan.workflowId), signal());
  const count = h.probes.length;
  assert.equal(h.kernel.execute(command).state, "already-applied");
  assert.equal(h.probes.length, count); assert.equal(h.publications, 1);

} finally {
await dispose();
}
});

it("required faults and missing detector support prevent plan/enqueue effects", async () => {
try {

  for (const missing of [false, true]) {
    const h = await harness(); if (missing) h.missing(); else h.faults.add("endpoint.ucpath.prod");
    const generation = h.database.getMeta().authorityGeneration;
    await assert.rejects(h.plans.prepare?.(h.ingress, signal()) ?? Promise.reject(new Error("fixture preparation is missing")), PreflightAdmissionRefusal);
    assert.throws(() => h.plans.plan(h.ingress), PreflightAdmissionRefusal);
    assert.equal(h.publications, 0); assert.equal(h.database.authority.runs.listByWorkflow(h.ingress.workflowId).length, 0);
    assert.equal(h.database.getMeta().authorityGeneration, generation);
  }

} finally {
await dispose();
}
});

it("a fault after planning refuses confirmation before plan consumption or session creation", async () => {
try {

  const h = await harness(); await h.plans.prepare?.(h.ingress, signal()); const plan = h.plans.plan(h.ingress);
  h.faults.add("endpoint.ucpath.prod"); await h.preflight.admission.prepare(h.preflight.currentScope(plan.workflowId), signal());
  const result = h.kernel.execute(h.command(plan)); assert.equal(result.state, "rejected");
  assert.equal(h.database.authority.startPlans.get(plan.startPlanId)?.consumedBy, undefined);
  assert.equal(h.database.authority.runSessions.listByWorkflow(plan.workflowId).length, 0); assert.equal(h.publications, 0);

} finally {
await dispose();
}
});

it("optional or unselected faults leave unrelated valid scopes usable; instance scopes cannot substitute", async () => {
try {

  const h = await harness(); h.faults.add("provider.census"); h.faults.add("endpoint.ucpath.test");
  await h.plans.prepare?.(h.ingress, signal()); assert.equal(h.kernel.execute(h.command(h.plans.plan(h.ingress))).state, "applied");
  assert.ok(!h.probes.includes("endpoint.ucpath.test"));
  const scope = h.preflight.currentScope(h.ingress.workflowId);
  const optional = { ...scope, requestedCapabilities: [...scope.requestedCapabilities, "provider.census" as RuntimeCapability].sort() };
  const report = await h.preflight.admission.prepare(optional, signal());
  assert.equal(report.results.find(result => result.check === "provider.census")?.status, "warning"); h.preflight.admission.assertReady(optional);
  assert.throws(
    () => h.preflight.admission.assertReady(h.preflight.currentScope(h.ingress.workflowId, { ucpath: "test" })),
    (error: unknown) => error instanceof PreflightAdmissionRefusal && error.reason === "scope-mismatch",
  );

} finally {
await dispose();
}
});

it("a protected-settings revision change invalidates admission without reusing a recent healthy report", async () => {
try {

  const h = await harness(); await h.plans.prepare?.(h.ingress, signal()); const plan = h.plans.plan(h.ingress);
  h.changeProtected(); const count = h.probes.length;
  assert.equal(h.kernel.execute(h.command(plan)).state, "rejected"); assert.equal(h.publications, 0); assert.equal(h.probes.length, count);
  assert.equal(h.database.authority.startPlans.get(plan.startPlanId)?.consumedBy, undefined);
  await h.plans.prepare?.(h.ingress, signal()); const resumed = { ...h.command(plan), commandId: "99999999-9999-4999-8999-999999999998" }; assert.equal(h.kernel.execute(resumed).state, "applied");

} finally {
await dispose();
}
});
