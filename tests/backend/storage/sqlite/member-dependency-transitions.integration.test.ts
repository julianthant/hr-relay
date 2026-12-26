import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { editOpenStore, editStoredProof } from "../../../support/helpers/backend/stored-proof-edit.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { afterEach, it, vi } from "vitest";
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

it("refuses settlement when the stored dependency changes between read and update", async () => {
  const f = await world.fixture(plan1TransientFailureStores(() => {}));
  const { dependencies, runs, runResults, lifecycleJournal } = f.database.authority;
  const parentId = f.run.envelope.runId;
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "yielded-delegation");
  const [active] = dependencies.listByParentRun(parentId);
  const [child] = runs.listChildren(parentId);
  assert.ok(active && child);
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "done");
  const result = runResults.get(child.envelope.runId);
  assert.ok(result);
  const commandId = lifecycleCommandId("delegation-settlement", { dependencyId: active.dependencyId, childRunId: child.envelope.runId,
    childAttempt: child.envelope.attempt, resultDigest: result.resultDigest });
  const command = lifecycleJournal.getCommand(commandId);
  assert.ok(command && "kind" in command && command.kind === "run-lifecycle");
  const request = DelegationSettlementRequestSchema.parse(command.request);
  editOpenStore(DatabaseSync, f, raw => {
    editStoredProof(raw, "command_audits_retained", "DELETE FROM command_audits WHERE command_id=?", [commandId]);
    editStoredProof(raw, undefined, "DELETE FROM commands WHERE id=?", [commandId]);
    editStoredProof(raw, undefined, "UPDATE delegation_dependencies SET payload_json=? WHERE id=?", [canonicalJsonStringify(active), active.dependencyId]);
    const prepare = raw.prepare.bind(raw);
    let changed = false;
    const spy = vi.spyOn(raw, "prepare").mockImplementation(sql => {
      if (sql.startsWith("UPDATE delegation_dependencies SET")) {
        const update = prepare("UPDATE delegation_dependencies SET payload_json=json_set(payload_json,'$.version',3) WHERE id=?");
        assert.equal(update.run(active.dependencyId).changes, 1);
        changed = true;
      }
      return prepare(sql);
    });
    try {
      assert.throws(() => dependencies.settle(request), /delegation-dependency-cas-conflict/u);
      assert.ok(changed);
    } finally {
      spy.mockRestore();
    }
    assert.equal(prepare("SELECT payload_json FROM delegation_dependencies WHERE id=?").get(active.dependencyId)?.payload_json, canonicalJsonStringify(active));
  });
  assert.deepEqual(dependencies.get(active.dependencyId), active);
  assert.equal(lifecycleJournal.getCommand(commandId), undefined);
  assert.equal(lifecycleJournal.findAuditByCommand(commandId), undefined);
});
