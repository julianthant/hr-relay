import { lifecycleModel } from "../../../support/helpers/backend/lifecycle-model.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it, vi } from "vitest";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { createApplicationLifecycle } from "../../../../src/backend/runs/lifecycle/application-lifecycle.js";
import { childExecutionParallelRoot as root, childExecutionParallelModules as modules, childWaitModules } from "../../../support/fixtures/child-execution-workflows.js";
import { plan1TransientFailureStores } from "../../../support/fixtures/plan1-operation-workflows.js";
import { createDelegationExecutionWorld } from "../../../support/helpers/backend/delegation-execution-world.js";
import { testWorkerLifetime, testWorkerPorts } from "../../../support/fixtures/run-lifecycle-fixtures.js";

const RESUME_AWAITS_RETRIES = "Retried members are still running. Resume when they finish.";
const world = createDelegationExecutionWorld({ root, modules });
afterEach(world.cleanup);

async function pausedParentWithRetriedMember() {
  const f = await world.fixture(plan1TransientFailureStores(() => {}), "fail", childWaitModules("manual"));
  await f.execution.step(f.run, world.SIGNAL);
  await f.execution.step(f.run, world.SIGNAL);
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "failed");
  const middleId = f.database.authority.runs.listChildren(f.run.envelope.runId)[0]?.envelope.runId; assert.ok(middleId);
  const failed = f.database.authority.runs.listChildren(middleId)[0]; assert.ok(failed?.lifecycle.state === "terminal");
  const command = (type: "pause" | "resume" | "retry" | "cancel", runId: string) => {
    const target = f.database.authority.runs.get(runId); assert.ok(target);
    return f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type, source: "dashboard", requestedBy: "local-operator",
      requestedAt: f.clock.now().toISOString(), target: { runId, expectedVersion: target.version } });
  };
  assert.equal(command("pause", middleId).state, "applied");
  assert.equal(command("resume", middleId).state, "applied");
  assert.equal(command("retry", failed.envelope.runId).state, "applied");
  assert.equal(f.database.authority.runs.get(middleId)?.pause?.state, "paused");
  const descriptors = { resolve: (id: string) => f.modules.find(module => module.descriptor.id === id)?.descriptor };
  const projection = createOperatorProjection({ database: f.database, reader: f.execution.lifecycle, descriptors,
    stateRoot: f.stateRoot, clock: f.clock, appVersion: "0.1.0", descriptorSetHash: f.run.envelope.contractFingerprint,
    ledger: { foldActivityRange: () => { throw new Error("unrequested activity"); } } });
  projection.rebuildFromTimeline();
  const lifecycle = createApplicationLifecycle({ database: f.database, model: lifecycleModel(f.database), requestQuit() {}, onFailure: error => { throw error; } });
  const resumeUnavailable = async () => (await lifecycle.snapshot()).targets.find(target => target.runId === middleId)?.resumeUnavailable;
  return { f, command, middleId, projection, resumeUnavailable };
}

it("withholds Resume with its catalogued reason while a retried member runs and serves it once the member settles", async () => {
  const { f, command, middleId, projection, resumeUnavailable } = await pausedParentWithRetriedMember();
  const waiting = projection.queueSurface(middleId);
  assert.equal(waiting?.pauseControl?.state, "paused");
  assert.equal(waiting.pauseControl.command, undefined);
  assert.ok(!waiting.actions.some(action => action.kind === "command" && action.command === "resume"));
  assert.deepEqual(waiting.liveMessage, { state: "present", value: RESUME_AWAITS_RETRIES });
  assert.equal(await resumeUnavailable(), true);
  assert.equal(command("resume", middleId).state, "rejected");

  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "done");
  projection.ingestAuthority();
  const settled = projection.queueSurface(middleId);
  assert.equal(settled?.pauseControl?.command, "resume");
  assert.equal(await resumeUnavailable(), false);
  assert.ok(settled.actions.some(action => action.kind === "command" && action.command === "resume"));
  assert.deepEqual(settled.liveMessage, { state: "present", value: "Pause recorded. Resume to continue." });
  assert.equal(command("resume", middleId).state, "applied");
});

function nestedOnlyCommandIds(path: string, runId: string): string[] {
  const peer = new DatabaseSync(path, { readOnly: true });
  try {
    return peer.prepare(`SELECT id FROM commands WHERE id IN (SELECT json_extract(row_key,'$[0]') FROM run_references
      WHERE table_name='commands' AND run_id=?) AND ? NOT IN (coalesce(target_id,''),coalesce(json_extract(request_json,'$.request.runId'),''),
      coalesce(json_extract(outcome_json,'$.result.runId'),''),coalesce(json_extract(request_json,'$.request.continuationOwner.runId'),''))`)
      .all(runId, runId).flatMap(row => typeof row.id === "string" ? [row.id] : []);
  } finally { peer.close(); }
}

it("reads only related lifecycle commands when checking whether a paused parent can resume", async () => {
  const { f, middleId, resumeUnavailable } = await pausedParentWithRetriedMember();
  const nestedOnly = nestedOnlyCommandIds(f.path, middleId);
  assert.ok(nestedOnly.length > 0, "another run's command references the paused parent only through a nested field");
  const descriptor = f.modules.find(module => module.descriptor.id === f.run.envelope.workflow)?.descriptor;
  assert.ok(descriptor);
  const unrelated = f.execution.start(descriptor, { emplId: "10800001", text: "parallel", mode: "ok" }, { dryRun: false });
  const unrelatedOrigin = f.database.authority.lifecycleJournal.findRunOrigin(unrelated.envelope.runId);
  assert.ok(unrelatedOrigin);
  f.database.dashboard.summaryWorkflows();

  // eslint-disable-next-line @typescript-eslint/unbound-method -- forwards the native receiver.
  const prepare = DatabaseSync.prototype.prepare;
  const returnedCommandIds = new Set<unknown>();
  const foreign: unknown[] = [];
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function(this: DatabaseSync, sql: string) {
    const statement = prepare.call(this, sql);
    if (/\bAS lookup_json\b/u.test(sql)) {
      const all = statement.all.bind(statement);
      vi.spyOn(statement, "all").mockImplementation((key, ...parameters) => {
        const rows = all(key, ...parameters);
        for (const row of rows) {
          returnedCommandIds.add(row.id);
          const lookup: unknown = typeof row.lookup_json === "string" ? JSON.parse(row.lookup_json) : undefined;
          const members: unknown[] = typeof lookup === "object" && lookup !== null
            ? ["targetId", "requestRunId", "resultRunId", "continuationOwnerRunId", "manifestId"].map((field): unknown => Reflect.get(lookup, field)) : [];
          if (!members.includes(key)) foreign.push(row.id);
        }
        return rows;
      });
    }
    return statement;
  });
  try {
    assert.equal(await resumeUnavailable(), true);
    assert.ok(returnedCommandIds.size > 0);
    assert.ok(!returnedCommandIds.has(unrelatedOrigin.commandId));
    assert.deepEqual(foreign, [], "each lookup returns only commands of its own run or manifest");
    assert.ok(nestedOnly.every(id => !returnedCommandIds.has(id)));
  } finally { spy.mockRestore(); }
});

it("drops the retry wait reason while a Stop waits on the claimed retried member", async () => {
  const { f, command, middleId, projection } = await pausedParentWithRetriedMember();
  const retried = f.database.authority.runs.listChildren(middleId).find(child => child.lifecycle.state !== "terminal"); assert.ok(retried);
  const descriptor = f.modules.find(module => module.descriptor.id === f.run.envelope.workflow)?.descriptor; assert.ok(descriptor);
  testWorkerPorts(f.database, f.clock, { path: f.path, descriptor, poolIndex: 1 });
  const { workerId } = testWorkerLifetime(f.database, descriptor.id, 1);
  const runtime = f.database.authority.runtimeConfig.get(); assert.ok(runtime);
  const claimed = f.execution.lifecycle.claimNext({ commandId: randomUUID(), workflow: descriptor.id, workerId, runtimeConfig: {
    generation: runtime.generation, settingsRevision: runtime.settingsRevision,
    settingsFingerprint: runtime.settingsFingerprint, configFingerprint: runtime.configFingerprint } });
  assert.ok(claimed.state === "applied" && "run" in claimed);
  assert.equal(claimed.run.envelope.runId, retried.envelope.runId);
  assert.equal(command("cancel", middleId).state, "applied");
  const stopping = f.database.authority.runs.get(middleId);
  assert.ok(stopping !== undefined && stopping.lifecycle.state !== "terminal");
  assert.equal(stopping.cancelRequested, true);
  projection.ingestAuthority();
  const row = projection.queueSurface(middleId);
  assert.ok(row !== undefined);
  assert.notDeepEqual(row.liveMessage, { state: "present", value: RESUME_AWAITS_RETRIES });
});
