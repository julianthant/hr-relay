import { unusedWorkerPool } from "../../../support/helpers/backend/unused-worker-pool.js";
import { currentBuildId } from "../../../../src/backend/runtime/build-id.js";
import { randomUUID } from "node:crypto";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { createStartPlanService } from "../../../../src/backend/runs/commands/start-plan-service.js";
import { singleAppliedRunId } from "../../../support/fixtures/operator-command-fixtures.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { releaseSeededWriteOwners } from "../../../support/helpers/timeline-write-fixture.js";
import { testWorkerPorts } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { syntheticDatabasePath } from "../../../support/helpers/synthetic-database-admission.js";

import assert_m0 from "node:assert/strict";
import { rmSync as rmSync_m0 } from "node:fs";
import { afterEach as afterEach_m0,describe as describe_m0,it as it_m0 } from "vitest";

import {
createCommandKernel as createCommandKernel_m0,
type CommandKernel as CommandKernel_m0
} from "../../../../src/backend/runs/commands/command-kernel.js";
import { RunRecordService as RunRecordService_m0 } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { composeCommandRequest as composeCommandRequest_m0,type CommandAction as CommandAction_m0 } from "../../../../src/dashboard/app/commands/command-dispatch.js";
import { settleCommandResult as settleCommandResult_m0 } from "../../../../src/dashboard/app/commands/command-result.js";
import { commandResultFeedEntry as commandResultFeedEntry_m0 } from "../../../../src/dashboard/surfaces/shared/actions/actions-model.js";
import type { ActionTarget as ActionTarget_m0 } from "../../../../src/dashboard/surfaces/shared/actions/actions.js";
import {
CommandRequestSchema as CommandRequestSchema_m0
} from "../../../../src/rules/commands/commands.js";
import { deriveItemId as deriveItemId_m0 } from "../../../../src/rules/identity/identifiers.js";
import { manualClock as manualClock_m0 } from "../../../../src/rules/time/clock.js";
import { NO_INTAKE_PROJECTIONS as NO_INTAKE_PROJECTIONS_m0,UNSTORED_CONFIG_IDENTITY as UNSTORED_CONFIG_IDENTITY_m0,UNWIRED_INTAKE_PARSER as UNWIRED_INTAKE_PARSER_m0 } from "../../../support/fixtures/intake-kernel-seams.js";
import { seedSyntheticRuntimeConfig as seedSyntheticRuntimeConfig_m0 } from "../../../support/fixtures/operator-command-fixtures.js";
import {
HASH_A as HASH_A_m0,
HASH_B as HASH_B_m0,
NOW as NOW_m0,
UUID_4 as UUID_4_m0
} from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN as QUEUED_RUN_m0,sequentialIdFactory as sequentialIdFactory_m0 } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { personLookupDescriptor as personLookupDescriptor_m0 } from "../../../support/helpers/registered-workflows.js";
import { AuthorityDatabase as AuthorityDatabase_m0 } from "../../../support/helpers/synthetic-storage-admission.js";

import assert_m1 from "node:assert/strict";
import { describe as describe_m1,it as it_m1 } from "vitest";
import {
composePlanWorkerCountCommand as composePlanWorkerCountCommand_m1,
composeStopWorkerCommand as composeStopWorkerCommand_m1
} from "../../../../src/dashboard/app/commands/command-dispatch.js";
import { CommandRequestSchema as CommandRequestSchema_m1 } from "../../../../src/rules/commands/commands.js";


{


const cleanup: (() => void | Promise<void>)[] = [];

const _afterEachFixture0 = async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
};

async function createHarness(): Promise<{
  database: AuthorityDatabase_m0;
  kernel: CommandKernel_m0;
  clock: ReturnType<typeof manualClock_m0>;
  lifecycle: RunRecordService_m0;
}> {
  const profile = await createBoundProfileFixture();
  const path = profile.path;
  const clock = manualClock_m0(new Date(NOW_m0));
  const database = AuthorityDatabase_m0.open(
    { path, busyTimeoutMs: 250, migrationOwner: "queue-lifecycle-proof" },
    clock,
  );
  cleanup.push(async () => {
    releaseSeededWriteOwners(database, clock.now().toISOString());
    database.close();
    await profile.close();
  });
  seedSyntheticRuntimeConfig_m0(database);

  const ids = sequentialIdFactory_m0("d");
  const lifecycle = new RunRecordService_m0({
    database,
    clock,
    ids,
    publishQueued: () => {},
  });

  const kernel = createCommandKernel_m0({
    lifecycle,
    appVersion: "0.1.0",

    configIdentity: UNSTORED_CONFIG_IDENTITY_m0,
    intakeParser: UNWIRED_INTAKE_PARSER_m0,
    intakeProjections: NO_INTAKE_PROJECTIONS_m0,
    authority: {
      withAuthorityTransaction: (work) => database.withAuthorityTransaction(work),
    },
    clock,
    ids,
    descriptors: {
      resolve: (workflow) => (workflow === "person-lookup" ? personLookupDescriptor_m0 : undefined),
    },
    writeResolution: {
      resolveAbsent: () => { throw new Error("unused in test"); },
      recheck: () => { throw new Error("unused in test"); },
    },
    workerRuntime: { pool: unusedWorkerPool() },
  });

  return { database, kernel, clock, lifecycle };
}

function enqueueRun(harness: Harness, runId: string, priority: "bulk" | "interactive" = "bulk"): void {
  const insert = harness.database.authority.runs.enqueue({
    ...QUEUED_RUN_m0,
    envelope: {
      ...QUEUED_RUN_m0.envelope,
      runId,
      itemId: runId,
      contractFingerprint: personLookupDescriptor_m0.contractFingerprint,
      configFingerprint: HASH_B_m0,
      configSnapshotId: UUID_4_m0,
      priority,
    },
  });
  assert_m0.equal(insert.state, "inserted");
}

type Harness = Awaited<ReturnType<typeof createHarness>>;

describe_m0("Queue commands: CAS binding, attribution, in-flight, and replay", () => {
afterEach_m0(_afterEachFixture0);

  it_m0("binds exact expectedVersion; stale version refuses with CAS conflict and records feed entry without state change", async () => {
    const harness = await createHarness();
    const runId = "11111111-1111-4000-8000-111111111111";
    enqueueRun(harness, runId);
    testWorkerPorts(harness.database, harness.clock, { path: syntheticDatabasePath(harness.database), descriptor: personLookupDescriptor_m0, poolIndex: 1 });
    const claimMember1 = harness.database.authority.workerSlots.get("person-lookup-worker-1");
    if (claimMember1 === undefined) throw new Error("fixture-claim-member-required");
    const claim = harness.database.authority.runs.claimNext({ workflow: "person-lookup", workerId: "person-lookup-worker-1", now: NOW_m0 });
    assert_m0.equal(claim.state, "claimed");
    const currentRun = harness.database.authority.runs.get(runId);
    assert_m0.ok(currentRun !== undefined);
    assert_m0.equal(currentRun.version, 2);

    // Cancel action with stale expectedVersion (1 instead of 2)
    const staleAction: CommandAction_m0 = {
      key: "cancel",
      label: "Cancel run",
      intent: "destructive",
      placement: ["menu"],
      kind: "command",
      command: "cancel",
      expectedVersion: 1,
    };
    const target: ActionTarget_m0 = { runId, expectedVersion: 1 };
    const composed = composeCommandRequest_m0(staleAction, target, {
      actorId: "test-operator",
      source: "queue",
    });
    assert_m0.equal(composed.state, "ready");
    if (composed.state !== "ready") return;

    const request = CommandRequestSchema_m0.parse(composed.request);
    const result = harness.kernel.execute(request);
    assert_m0.equal(result.state, "conflict");
    if (result.state !== "conflict") return;
    assert_m0.equal(result.currentVersion, 2);


    const settlement = settleCommandResult_m0(result);
    assert_m0.equal(settlement.kind, "refused");
    if (settlement.kind !== "refused") return;
    assert_m0.equal(settlement.reason, "conflict");
    assert_m0.equal(settlement.currentVersion, 2);

    // Record into persistent failure feed
    const feed = commandResultFeedEntry_m0({
      settlement,
      targetRunId: runId,
      expectedVersion: 1,
      commandId: result.commandId,
      subject: "Test Run",
      workflowLabel: "Person lookup",
      actionLabel: staleAction.label,
      clock: "12:00 PM",
      actorId: "test-operator",
    });
    assert_m0.ok(feed !== undefined);
    assert_m0.equal(feed.targetRunId, runId);
    assert_m0.equal(feed.expectedVersion, 1);

    // Confirm authority row is completely unchanged
    const after = harness.database.authority.runs.get(runId);
    assert_m0.deepEqual(after, currentRun);
  });

  it_m0("stamps source: 'queue' when dispatched from Queue and source: 'run-detail' from Run Detail", () => {
    const action: CommandAction_m0 = {
      key: "cancel",
      label: "Cancel",
      intent: "destructive",
      placement: ["menu"],
      kind: "command",
      command: "cancel",
      expectedVersion: 1,
    };
    const target: ActionTarget_m0 = { runId: "11111111-1111-4000-8000-111111111111", expectedVersion: 1 };

    const queueComposed = composeCommandRequest_m0(action, target, {
      actorId: "operator-1",
      source: "queue",
    });
    assert_m0.equal(queueComposed.state, "ready");
    if (queueComposed.state === "ready") {
      const parsed = CommandRequestSchema_m0.parse(queueComposed.request);
      assert_m0.equal(parsed.source, "queue");
    }

    const detailComposed = composeCommandRequest_m0(action, target, {
      actorId: "operator-1",
      source: "run-detail",
    });
    assert_m0.equal(detailComposed.state, "ready");
    if (detailComposed.state === "ready") {
      const parsed = CommandRequestSchema_m0.parse(detailComposed.request);
      assert_m0.equal(parsed.source, "run-detail");
    }
  });

  it_m0("refuses direct retry/restart mutation and directs operator to Rerun modal", () => {
    const retryAction: CommandAction_m0 = {
      key: "retry",
      label: "Retry",
      intent: "neutral",
      placement: ["menu"],
      kind: "command",
      command: "retry",
      expectedVersion: 1,
    };
    const target: ActionTarget_m0 = { runId: "11111111-1111-4000-8000-111111111111", expectedVersion: 1 };
    const composed = composeCommandRequest_m0(retryAction, target, {
      actorId: "operator-1",
      source: "queue",
    });
    assert_m0.equal(composed.state, "refused");
    if (composed.state === "refused") {
      assert_m0.match(composed.reason, /Open Rerun to review steps and values before starting a new run/u);
    }
  });

  it_m0("suppresses duplicate in-flight dispatch and permits dispatch after settlement", () => {
    const inFlight = new Set<string>();
    const runId = "11111111-1111-4000-8000-111111111111";
    const inFlightKey = `${runId}:cancel`;

    let dispatches = 0;
    const triggerDispatch = () => {
      if (inFlight.has(inFlightKey)) return "suppressed";
      inFlight.add(inFlightKey);
      dispatches += 1;
      return "dispatched";
    };

    // First click: dispatches
    assert_m0.equal(triggerDispatch(), "dispatched");
    assert_m0.equal(dispatches, 1);

    // Rapid second & third clicks while in flight: suppressed
    assert_m0.equal(triggerDispatch(), "suppressed");
    assert_m0.equal(triggerDispatch(), "suppressed");
    assert_m0.equal(dispatches, 1);

    // First finishes and clears inFlight
    inFlight.delete(inFlightKey);

    // Subsequent click is allowed
    assert_m0.equal(triggerDispatch(), "dispatched");
    assert_m0.equal(dispatches, 2);
  });

  it_m0("retains commandId across uncertain network response and exact replay produces single accepted effect", async () => {
    const harness = await createHarness();
    const active = harness.database.authority.runtimeConfig.get();
    assert_m0.ok(active);
    const planner = createStartPlanService({ authority: harness.database, authorityRead: harness.database,
      descriptors: { resolve: workflow => workflow === personLookupDescriptor_m0.id ? personLookupDescriptor_m0 : undefined },
      clock: harness.clock, ids: { uuid: randomUUID }, planTtlMs: 600_000, plannedBy: LOCAL_OPERATOR_ACTOR_ID,
      configFingerprint: active.configFingerprint, configSnapshotId: active.configSnapshotId });
    const plan = planner.plan({ workflowId: personLookupDescriptor_m0.id, submissions: [QUEUED_RUN_m0.input.raw], dryRun: false,
      selectedStepKeys: personLookupDescriptor_m0.timeline.map(step => step.key) });
    assert_m0.equal(plan.planned.length, 1);
    assert_m0.equal(plan.refused.length, 0);
    const started = harness.kernel.execute({ commandId: randomUUID(), family: "start", type: "start-run", source: "dashboard",
      requestedBy: LOCAL_OPERATOR_ACTOR_ID, requestedAt: harness.clock.now().toISOString(), target: { workflowId: personLookupDescriptor_m0.id,
        startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints });
    const runId = singleAppliedRunId(started);

    const action: CommandAction_m0 = {
      key: "cancel",
      label: "Cancel run",
      intent: "destructive",
      placement: ["menu"],
      kind: "command",
      command: "cancel",
      expectedVersion: 1,
    };
    const target: ActionTarget_m0 = { runId, expectedVersion: 1 };

    // Initial dispatch retains commandId & requestedAt
    const commandId = "33333333-3333-4000-8000-333333333333";
    const requestedAt = "2026-09-22T12:00:00.000Z";

    const composed1 = composeCommandRequest_m0(action, target, {
      actorId: LOCAL_OPERATOR_ACTOR_ID,
      source: "queue",
      commandId,
      requestedAt,
    });
    assert_m0.equal(composed1.state, "ready");
    if (composed1.state !== "ready") return;

    // Simulate successful kernel execution
    const request1 = CommandRequestSchema_m0.parse(composed1.request);
    const result1 = harness.kernel.execute(request1);
    assert_m0.equal(result1.state, "applied");


    const composedReplay = composeCommandRequest_m0(action, target, {
      actorId: LOCAL_OPERATOR_ACTOR_ID,
      source: "queue",
      commandId, // exact same commandId
      requestedAt, // exact same requestedAt
    });
    assert_m0.equal(composedReplay.state, "ready");
    if (composedReplay.state !== "ready") return;

    const requestReplay = CommandRequestSchema_m0.parse(composedReplay.request);
    const resultReplay = harness.kernel.execute(requestReplay);

    // Idempotent replay recognized by the journal: already-applied
    assert_m0.equal(resultReplay.state, "already-applied");
    assert_m0.equal(resultReplay.commandId, commandId);

    const settlement = settleCommandResult_m0(resultReplay);
    assert_m0.equal(settlement.kind, "applied");
    assert_m0.equal(settlement.replayed, true);
  });
});

it_m0("composes Delete with the served target, version, and command identity", () => {
  const runId = "66666666-6666-4000-8000-666666666666";
  const commandId = "77777777-7777-4000-8000-777777777777";
  const action: CommandAction_m0 = {
    key: "delete",
    label: "Delete run",
    intent: "destructive",
    placement: ["menu"],
    kind: "command",
    command: "delete",
    expectedVersion: 3,
  };
  const composed = composeCommandRequest_m0(action, { runId, expectedVersion: 3 }, {
    actorId: "operator-1",
    source: "queue",
    commandId,
    requestedAt: NOW_m0,
  });
  assert_m0.equal(composed.state, "ready");
  assert_m0.deepEqual(CommandRequestSchema_m0.parse(composed.request), {
    commandId,
    requestedAt: NOW_m0,
    requestedBy: "operator-1",
    source: "queue",
    family: "run",
    type: "delete",
    target: { runId, expectedVersion: 3 },
  });
});
}

{


const ACTOR = { actorId: "local-operator", source: "session-panel" } as const;

describe_m1("the controls post the arms the wire declares", () => {

  it_m1("plans a first pool against basis 0 — the honest basis, not a guess", () => {
    const request = CommandRequestSchema_m1.parse(composePlanWorkerCountCommand_m1(
      { workflowId: "separations", desiredWorkers: 1, expectedVersion: 0 },
      ACTOR,
    ));
    assert_m1.deepEqual(request.target, { workflowId: "separations", expectedVersion: 0 });
  });

  it_m1("stops a worker against its member lifetime and version", () => {
    const request = CommandRequestSchema_m1.parse(composeStopWorkerCommand_m1(
      { workerId: "person-lookup-worker-1", workflowId: "person-lookup", lifetimeId: "aaaaaaaa-0001-4000-8000-000100000000", version: 12 },
      ACTOR,
    ));

    assert_m1.equal(request.type, "stop-worker");
    assert_m1.deepEqual(request.target, { workerId: "person-lookup-worker-1", workflowId: "person-lookup", lifetimeId: "aaaaaaaa-0001-4000-8000-000100000000", expectedVersion: 12 });
  });
});
}

it_m0("verifies real cascade tombstones after a lost delete reply and explicit executor recovery", async () => {
  const { createCommandKernelTestWorld } = await import("../../../support/helpers/backend/command-kernel-harness.js");
  const { kernelRejectMemberRecord } = await import("../../../support/helpers/backend/kernel-reject-member-run.js");
  const { singleAppliedRunId } = await import("../../../support/fixtures/operator-command-fixtures.js");
  const { createItemAttemptHistoryQuery } = await import("../../../../src/backend/runs/queries/item-attempt-history.js");
  const { sqliteRunReader } = await import("../../../support/helpers/canonical-run-reader.js");
  const { createDashboardClient } = await import("../../../../src/dashboard/client/index.js");
  const { CommandExecutor } = await import("../../../../src/dashboard/app/commands/command-executor.js");
  const { verifyShellCommandEffect } = await import("../../../../src/dashboard/app/commands/command-dispatch.js");
  const world = createCommandKernelTestWorld();
  try {
    const h = await world.createHarness();
    const plan = world.createPlan(h, world.rejectActiveDescriptor, ["10800000"]);
    const parentId = singleAppliedRunId(h.kernel.execute(world.startCommand(plan)));
    const parent = h.database.authority.runs.get(parentId); assert_m0.ok(parent);
    const childId = "aaaaaaaa-4444-4444-8444-aaaaaaaaaaaa", manifestId = "bbbbbbbb-4444-4444-8444-bbbbbbbbbbbb", dependencyId = "cccccccc-4444-4444-8444-cccccccccccc";
    const childItemId = deriveItemId_m0("kernel-reject", "child:delete");
    const policy = { onChildFailed: "fail-parent" as const, cascadeCancel: "cascade" as const, afterChildRetry: "resume-parent" as const, visibility: "inline" as const };
    assert_m0.equal(h.database.authority.runs.enqueue(kernelRejectMemberRecord(parent, parentId, childId, "child:delete", "kr-170000-4444", "delete-edge", NOW_m0)).state, "inserted");
    h.database.authority.delegationManifests.insert({ manifestId, parentRunId: parentId, edgeId: "delete-edge", inputSchemaHash: HASH_A_m0, resultSchemaHash: HASH_B_m0,
      cardinality: "one", join: "one", policy, children: [{ dependencyId, childRunId: childId, childItemId, canonicalInputFingerprint: HASH_A_m0 }], createdAt: NOW_m0, manifestFingerprint: HASH_A_m0 });
    h.database.authority.dependencies.insert({ dependencyId, manifestId, edgeId: "delete-edge", parentRunId: parentId, childRunId: childId, childItemId, policy, state: "active", version: 1, createdAt: NOW_m0, updatedAt: NOW_m0 });
    for (const id of [parentId, childId]) {
      const run = h.database.authority.runs.get(id); assert_m0.ok(run);
      assert_m0.equal(h.database.authority.runs.transition({ runId: id, expectedVersion: run.version, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW_m0 }, now: NOW_m0 }).state, "applied");
    }
    const terminal = h.database.authority.runs.get(parentId); assert_m0.ok(terminal);
    const request = world.runCommand("delete", parentId, terminal.version);
    const history = createItemAttemptHistoryQuery({ database: h.database, reader: sqliteRunReader(h.database, h.clock), descriptors: { resolve: () => ({}) } });
    const bodies: string[] = [];
    const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
      if (url.endsWith("/commands")) {
        assert_m0.equal(typeof init?.body, "string"); if (typeof init?.body !== "string") throw new Error("missing body");
        bodies.push(init.body);
        const result = h.kernel.execute(CommandRequestSchema_m0.parse(JSON.parse(init.body)));
        if (bodies.length === 1) throw new Error("lost acknowledgment");
        return Response.json(result);
      }
      const selectedId = url.includes(childId) ? childId : parentId;
      return Response.json(history.read(selectedId, { limit: 25 }));
    } });
    let scope: import("../../../../src/dashboard/app/commands/command-executor.js").CommandExecutionScope | undefined = { actorId: request.requestedBy, client, authority: {}, dayRequest: { day: "2026-08-03" } };
    const executor = new CommandExecutor(() => scope);
    const readback: import("../../../../src/dashboard/app/commands/command-executor.js").CommandExecutionOptions["readback"] = (child, reply) => verifyShellCommandEffect(client, "2026-08-03", child, reply);
    const firstScope = scope;
    assert_m0.equal((await executor.execute(request, { scope, readback })).kind, "uncertain");
    assert_m0.equal(h.database.authority.runs.get(parentId), undefined); assert_m0.equal(h.database.authority.runs.get(childId), undefined);
    scope = undefined;
    assert_m0.equal((await executor.replay(request.commandId, { scope: firstScope, readback })).kind, "refused");
    scope = { ...firstScope, authority: {}, dayRequest: { day: "2026-08-04" } };
    const result = await executor.replay(request.commandId, { scope, readback });
    assert_m0.equal(result.kind, "confirmed"); assert_m0.deepEqual(bodies, [bodies[0], bodies[0]]);
    assert_m0.ok(result.reply !== undefined && "affectedTargets" in result.reply);
    assert_m0.deepEqual(result.reply.affectedTargets.map(target => target.family === "run" ? target.runId : undefined), [childId, parentId]);
  } finally {
    for (const database of world.openDatabases.splice(0)) database.close();
    for (const profile of world.profiles.splice(0)) await profile.close();
    for (const path of world.roots.splice(0)) rmSync_m0(path, { recursive: true, force: true });
  }
});
