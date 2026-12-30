import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { z } from "zod";
import { childSettledObservationModules } from "../../../support/fixtures/child-execution-workflows.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { createDelegationExecutionWorld } from "../../../support/helpers/backend/delegation-execution-world.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

it("delegation invocation reads inside a transaction follow its writes and forget a rolled-back savepoint", async () => {
  const world = createDelegationExecutionWorld(childSettledObservationModules);
  cleanups.push(world.cleanup);
  const f = await world.fixture();
  await f.execution.execute(f.run, world.SIGNAL);
  const parentRunId = f.run.envelope.runId;
  const committed = f.database.authority.lifecycleJournal.listDelegationInvocations(parentRunId);
  const first = committed[0];
  assert.ok(first);
  const commandId = randomUUID();
  const request = { ...z.record(z.string(), z.unknown()).parse(first.request), commandId };
  const extra = { ...first, commandId, request,
    requestFingerprint: sha256Hex(`hrauto:run-lifecycle-command:v1\0${first.operation}\0${canonicalJsonStringify(request)}`) };

  f.database.withAuthorityTransaction(repositories => {
    const journal = repositories.lifecycleJournal;
    assert.deepEqual(journal.listDelegationInvocations(parentRunId), committed);
    assert.throws(() => f.database.withAuthorityTransaction(nested => {
      assert.equal(nested.lifecycleJournal.insertCommand(extra).state, "inserted");
      assert.equal(nested.lifecycleJournal.listDelegationInvocations(parentRunId).length, committed.length + 1);
      throw new Error("roll back the savepoint");
    }), /roll back the savepoint/u);
    assert.deepEqual(journal.listDelegationInvocations(parentRunId), committed);
  });
  assert.deepEqual(f.database.authority.lifecycleJournal.listDelegationInvocations(parentRunId), committed);
});

it("proves ready children only for an unpaused parent that no worker has claimed since", async () => {
  const world = createDelegationExecutionWorld(childSettledObservationModules);
  cleanups.push(world.cleanup);
  const f = await world.fixture();
  const { runId } = f.run.envelope;
  const { dependencies, runs } = f.database.authority;
  const command = (type: "pause" | "resume") => {
    const run = runs.get(runId);
    assert.ok(run);
    assert.equal(f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type, source: "dashboard", requestedBy: "local-operator",
      requestedAt: f.clock.now().toISOString(), target: { runId, expectedVersion: run.version } }).state, "applied");
  };
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "yielded-delegation");
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "done");
  assert.equal(dependencies.readiness(runId, "join").state, "waiting");
  assert.deepEqual(dependencies.waitState(runId, "timeline"), { nodeId: "members", state: "running" });

  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "done");
  assert.equal(dependencies.readiness(runId, "join").state, "ready");
  assert.deepEqual(dependencies.waitState(runId, "timeline"), { nodeId: "members", state: "running", childrenReady: true });
  assert.deepEqual(dependencies.waitState(runId), { nodeId: "members", state: "running" });
  command("pause");
  assert.deepEqual(dependencies.waitState(runId, "timeline"), { nodeId: "members", state: "running" });
  command("resume");
  assert.deepEqual(dependencies.waitState(runId, "timeline"), { nodeId: "members", state: "running", childrenReady: true });

  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "done");
  assert.equal(runs.get(runId)?.lifecycle.state, "terminal");
  assert.equal(dependencies.waitState(runId, "timeline"), null);
});
