import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { DelegationSettlementRequestSchema } from "../../../../src/backend/storage/sqlite/delegation-contracts.js";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";
import { childPolicyModules } from "../../../support/fixtures/child-execution-workflows.js";
import { plan1TransientFailureStores } from "../../../support/fixtures/plan1-operation-workflows.js";
import { createDelegationExecutionWorld } from "../../../support/helpers/backend/delegation-execution-world.js";

const world = createDelegationExecutionWorld(childPolicyModules("cascade"));
afterEach(world.cleanup);

it.each([
  { outcome: "done", state: "satisfied", replace: false },
  { outcome: "failed", state: "failed", replace: true },
  { outcome: "cancelled", state: "cancelled", replace: true },
] as const)("settles an active member as $state and permits replacement: $replace", async ({ outcome, state, replace }) => {
  const f = await world.fixture(plan1TransientFailureStores(() => {}), outcome === "failed" ? "fail" : "ok");
  const { dependencies, runs, runResults, lifecycleJournal } = f.database.authority;
  const parentId = f.run.envelope.runId;
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "yielded-delegation");
  const [active] = dependencies.listByParentRun(parentId);
  const [child] = runs.listChildren(parentId);
  assert.ok(active && child);
  assert.equal(active.state, "active");
  assert.equal(active.version, 1);

  const command = (type: "retry" | "cancel", version: number) => f.execution.kernel.execute({
    commandId: randomUUID(), family: "run", type, source: "dashboard", requestedBy: "local-operator",
    requestedAt: f.clock.now().toISOString(), target: { runId: child.envelope.runId, expectedVersion: version },
  });
  assert.equal(command("retry", child.version).state, "rejected");
  if (outcome === "cancelled") assert.equal(command("cancel", child.version).state, "applied");
  else assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, outcome);

  const ended = runs.get(child.envelope.runId);
  const result = runResults.get(child.envelope.runId);
  const settled = dependencies.get(active.dependencyId);
  assert.ok(ended?.lifecycle.state === "terminal" && result && settled);
  assert.equal(ended.lifecycle.outcome, outcome);
  assert.equal(settled.state, state);
  assert.equal(settled.version, 2);

  const settlementCommand = lifecycleJournal.getCommand(lifecycleCommandId("delegation-settlement", {
    dependencyId: active.dependencyId, childRunId: child.envelope.runId,
    childAttempt: child.envelope.attempt, resultDigest: result.resultDigest,
  }));
  assert.ok(settlementCommand && "kind" in settlementCommand && settlementCommand.kind === "run-lifecycle");
  const settlement = DelegationSettlementRequestSchema.parse(settlementCommand.request);
  assert.deepEqual(dependencies.settle(settlement), settled);
  assert.throws(() => dependencies.settle({ ...settlement, resultDigest: "0".repeat(64) }), /delegation-settlement-evidence-mismatch/u);
  assert.throws(() => dependencies.settle({ ...settlement, expectedVersion: settled.version }), /delegation-settlement-replay-divergent/u);

  assert.deepEqual(dependencies.get(active.dependencyId), settled);
  if (!replace) {
    assert.throws(() => command("retry", ended.version), /delegation-retry-terminal-proof-unavailable/u);
    assert.deepEqual(dependencies.get(active.dependencyId), settled);
    return;
  }
  assert.equal(command("retry", ended.version).state, "applied");
  assert.equal(dependencies.get(active.dependencyId)?.state, "active");
  assert.equal(dependencies.get(active.dependencyId)?.version, 3);
  assert.throws(() => dependencies.settle(settlement), /delegation-settlement-child-mismatch/u);
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "done");
  assert.equal(dependencies.get(active.dependencyId)?.state, "satisfied");
  assert.equal(dependencies.get(active.dependencyId)?.version, 4);
});
