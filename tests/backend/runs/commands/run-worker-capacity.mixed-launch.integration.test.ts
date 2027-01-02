import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it, vi } from "vitest";
import { RunWorkerStartupError } from "../../../../src/backend/runs/commands/run-worker-capacity.js";
import { createStartPlanService } from "../../../../src/backend/runs/commands/start-plan-service.js";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { lifecycleCommandId } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { PreflightAdmissionRefusal, PreflightAdmissionScopeSchema } from "../../../../src/rules/preflight/preflight-admission.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { WRITE_FIXTURE_RUN_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { writeFixtureDescriptor, writeFixtureQueuedRun } from "../../../support/fixtures/write-sequencer-descriptors.js";
import { coldPool } from "../../../support/helpers/backend/cold-worker-pool.js";
import { scriptedWorkerSpawner, type ScriptedWorkerChild } from "../../../support/helpers/backend/fake-worker-port.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { editOpenStore, editStoredProof } from "../../../support/helpers/backend/stored-proof-edit.js";

const writes = createParkedWriteRoundTripTestWorld();
afterEach(writes.cleanup);

type World = Awaited<ReturnType<typeof writes.roundTrip>>;
type Mode = "blocked Preflight" | "settled startup exit" | "unproved Check" | "failed restoration read";

function planSibling({ database, clock }: World) {
  const active = database.authority.runtimeConfig.get();
  assert.ok(active);
  const descriptor = writeFixtureDescriptor;
  const planner = createStartPlanService({ authority: database, authorityRead: database,
    descriptors: { resolve: id => id === descriptor.id ? descriptor : undefined }, clock, ids: { uuid: randomUUID },
    planTtlMs: 600_000, configFingerprint: active.configFingerprint, configSnapshotId: active.configSnapshotId, plannedBy: "local-operator" });
  const plan = planner.plan({ workflowId: descriptor.id, submissions: [{ eid: "10854321" }], dryRun: false });
  assert.deepEqual(plan.refused, []);
  assert.equal(plan.planned.length, 1);
  return { commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard",
    family: "start", type: "start-run", target: { workflowId: descriptor.id, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion },
    payload: plan.fingerprints } as const;
}

function seedUnrelated({ database }: World, lifecycle: ReturnType<typeof testRunService>) {
  const active = database.authority.runtimeConfig.get();
  assert.ok(active);
  const seed = RunRecordSchema.parse(writeFixtureQueuedRun({ runId: randomUUID(), itemId: randomUUID(), dryRun: true }));
  const unrelated = RunRecordSchema.parse({ ...seed, envelope: { ...seed.envelope,
    configSnapshotId: active.configSnapshotId, configFingerprint: active.configFingerprint } });
  assert.equal(database.authority.runs.enqueue(unrelated).state, "inserted");
  const paused = lifecycle.pause({ commandId: randomUUID(), runId: unrelated.envelope.runId, expectedVersion: unrelated.version, origin: "operator" });
  assert.ok(paused.state === "applied");
  return paused.run;
}

function holdColdStartup(f: World, lifecycle: ReturnType<typeof testRunService>, mode: Mode) {
  const { database } = f, parked = database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(parked);
  const scope = PreflightAdmissionScopeSchema.parse({ configSnapshotId: parked.envelope.configSnapshotId,
    configFingerprint: parked.envelope.configFingerprint, descriptorFingerprint: writeFixtureDescriptor.contractFingerprint, requestedCapabilities: ["executor.run"] });
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const children: ScriptedWorkerChild[] = [];
  const child = scriptedWorkerSpawner(children, { ready: false });
  const pool = coldPool(f, lifecycle, 1, {
    preflight: { currentScope: () => scope, admission: { async prepare() {
      entered.resolve();
      await release.promise;
      if (mode !== "settled startup exit") throw new PreflightAdmissionRefusal("blocked", "Synthetic cold Preflight refusal");
    }, assertReady() {} } },
    spawn: (spec) => {
      if (mode !== "settled startup exit") return assert.fail("blocked Preflight spawned a worker");
      return child(spec);
    },
  });
  return { ...pool, entered, release, children };
}

function appliedCheck(f: World, commandId: string) {
  const { database } = f, { runs, commandAudits, lifecycleJournal } = database.authority;
  const checked = runs.get(WRITE_FIXTURE_RUN_ID), requested = writes.parkedIntent(database);
  assert.ok(checked?.lifecycle.state === "queued" && requested.status === "parked" && requested.recheck?.commandId === commandId);
  const checkAudit = commandAudits.findByCommand(commandId);
  const continuationId = lifecycleCommandId("write-recheck", commandId);
  const continuation = lifecycleJournal.findAuditByCommand(continuationId);
  assert.ok(checkAudit && continuation);
  return { checked, requested, continuationId, continuation, checkAudit };
}

function arrangeRestoration(f: World, mode: Mode, continuationId: string, restoreError: Error) {
  const { database } = f;
  if (mode === "unproved Check") editOpenStore(DatabaseSync, f, raw =>
    editStoredProof(raw, "command_audits_retained", "DELETE FROM command_audits WHERE command_id=?", [continuationId]));
  if (mode === "failed restoration read") {
    const transaction = database.withAuthorityTransaction.bind(database);
    const fault = vi.spyOn(database, "withAuthorityTransaction").mockImplementation(
      <Result>(work: (repositories: AuthorityRepositories) => Result) => transaction(repositories => work({
        ...repositories, writeAttempts: { ...repositories.writeAttempts, get: () => { throw restoreError; } },
      })));
    return () => fault.mockRestore();
  }
  return () => {};
}

async function settleStartupExits(startup: ReturnType<typeof holdColdStartup>, verifyUnclaimed: () => void) {
  await vi.waitFor(() => assert.equal(startup.children.length, 1));
  const worker = startup.children[0];
  assert.ok(worker);
  verifyUnclaimed();
  worker.exit(1, null);
  await vi.waitFor(() => assert.equal(startup.children.length, 2));
  const replacement = startup.children[1];
  assert.ok(replacement);
  verifyUnclaimed();
  replacement.exit(1, null);
  await vi.waitFor(() => assert.equal(startup.workers.pool.snapshot().find(view => view.member.workerId === replacement.workerId)?.exit?.settlement, "settled"));
}

async function assertMixedLaunch(mode: Mode) {
  const f = await writes.roundTrip();
  await f.park(true);
  const { database, clock, kernel, world } = f;
  const { runs, writeAttempts, commandAudits, lifecycleJournal, timelineEvents } = database.authority;
  const parked = runs.get(WRITE_FIXTURE_RUN_ID), intent = writes.parkedIntent(database);
  assert.ok(parked?.lifecycle.state === "parked-write" && intent.status === "parked");
  const attempts = writeAttempts.listByIntent(intent.writeIntentId), events = [...world.events];
  const originalPark = timelineEvents.page({ runId: WRITE_FIXTURE_RUN_ID });
  const lifecycle = testRunService(database, clock, writeFixtureDescriptor);
  const unrelated = seedUnrelated(f, lifecycle);
  const startup = holdColdStartup(f, lifecycle, mode);
  const commands = startup.service(kernel), start = planSibling(f);
  const restoreError = new Error("Synthetic write attempt proof read failed");
  let stopRestoreFault = () => {};
  try {
    const applied = await commands.submit(start);
    assert.ok(applied.state === "applied");
    const target = applied.affectedTargets.find(item => item.family === "run");
    assert.ok(target?.family === "run");
    const queued = runs.get(target.runId);
    assert.ok(queued?.lifecycle.state === "queued" && queued.version === 1 && queued.claimGeneration === 0);
    assert.notEqual(queued.envelope.itemId, parked.envelope.itemId);
    const startAudit = commandAudits.findByCommand(start.commandId);
    assert.ok(startAudit);

    await startup.entered.promise;
    const check = writes.resolutionCommand("recheck-write", { runId: WRITE_FIXTURE_RUN_ID, expectedVersion: parked.version,
      writeIntentId: intent.writeIntentId, intentGeneration: intent.generation }, {});
    const checkResult = await commands.submit(check);
    assert.equal(checkResult.state, "applied");
    const { checked, requested, continuationId, continuation, checkAudit } = appliedCheck(f, check.commandId);
    stopRestoreFault = arrangeRestoration(f, mode, continuationId, restoreError);

    startup.release.resolve();
    if (mode === "settled startup exit") await settleStartupExits(startup, () => assert.deepEqual(runs.get(target.runId), queued));
    await vi.waitFor(() => assert.ok(startup.failures.some(failure => failure instanceof RunWorkerStartupError)));
    const restoreId = lifecycleCommandId("held-write-recheck", { runId: WRITE_FIXTURE_RUN_ID, version: checked.version });
    const launchId = lifecycleCommandId("failed-launch", { commandId: start.commandId, runId: target.runId });
    if (mode === "unproved Check" || mode === "failed restoration read") {
      if (mode === "failed restoration read") assert.ok(startup.failures.some(failure =>
        failure.cause instanceof AggregateError && failure.cause.errors.includes(restoreError)));
      assert.deepEqual(runs.get(target.runId), queued);
      assert.deepEqual(runs.get(WRITE_FIXTURE_RUN_ID), checked);
      assert.deepEqual(writes.parkedIntent(database), requested);
      assert.equal(lifecycleJournal.findAuditByCommand(restoreId), undefined);
      assert.equal(lifecycleJournal.findAuditByCommand(launchId), undefined);
    } else {
      const restored = runs.get(WRITE_FIXTURE_RUN_ID), failed = runs.get(target.runId);
      assert.ok(restored);
      assert.deepEqual(restored.lifecycle, parked.lifecycle);
      assert.deepEqual(restored.envelope, checked.envelope);
      assert.equal(restored.version, checked.version + 1);
      assert.equal(restored.claimGeneration, parked.claimGeneration);
      assert.deepEqual(writes.parkedIntent(database), { ...intent, version: intent.version + 2, updatedAt: clock.now().toISOString() });
      assert.ok(failed?.lifecycle.state === "terminal");
      assert.equal(failed.lifecycle.outcome, "interrupted");
      assert.deepEqual(failed.lifecycle.launchFailure, { commandId: start.commandId, queuedVersion: 1,
        reason: mode === "settled startup exit" ? "exited-before-ready" : "preflight-refused" });
      assert.equal(failed.claimGeneration, 0);
      assert.ok(lifecycleJournal.findAuditByCommand(restoreId));
      assert.ok(lifecycleJournal.findAuditByCommand(launchId));
      assert.deepEqual(lifecycleJournal.findAuditByCommand(continuationId), continuation);
      assert.deepEqual(await commands.submit(start), { ...applied, state: "already-applied" });
      assert.deepEqual(kernel.execute(check), { ...checkResult, state: "already-applied" });
      assert.deepEqual(runs.get(target.runId), failed);
    }
    assert.deepEqual(commandAudits.findByCommand(start.commandId), startAudit);
    assert.deepEqual(commandAudits.findByCommand(check.commandId), checkAudit);
    assert.deepEqual(writeAttempts.listByIntent(intent.writeIntentId), attempts);
    assert.deepEqual(database.authority.writeIntents.listByRun(target.runId), []);
    assert.deepEqual(runs.get(unrelated.envelope.runId), unrelated);
    assert.deepEqual(world.events, events);
    assert.deepEqual(timelineEvents.page({ runId: WRITE_FIXTURE_RUN_ID }).filter(row => row.payload.kind === "write-parked"),
      originalPark.filter(row => row.payload.kind === "write-parked"));
  } finally {
    stopRestoreFault();
    startup.release.resolve();
    await startup.close();
  }
}

it.each(["blocked Preflight", "settled startup exit"] as const)(
  "settles the original Start independently from its held Check after %s", assertMixedLaunch, 15_000);

it.each(["unproved Check", "failed restoration read"] as const)(
  "retains the original Start when restoration cannot prove the Check through %s", assertMixedLaunch, 15_000);
