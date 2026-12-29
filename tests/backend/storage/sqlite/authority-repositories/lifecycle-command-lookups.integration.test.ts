import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it } from "vitest";
import { childExecutionParallelRoot as root, childExecutionParallelModules as modules } from "../../../../support/fixtures/child-execution-workflows.js";
import { createDelegationExecutionWorld } from "../../../../support/helpers/backend/delegation-execution-world.js";
import { DelegationSettlementRequestSchema } from "../../../../../src/backend/storage/sqlite/delegation-contracts.js";
import { lifecycleCommandId } from "../../../../../src/rules/commands/lifecycle-command-id.js";
import { runLifecycleRequestFingerprint } from "../../../../../src/backend/storage/sqlite/native-lifecycle-request.js";
import { editStoredProof } from "../../../../support/helpers/backend/stored-proof-edit.js";

const world = createDelegationExecutionWorld({ root, modules });
afterEach(world.cleanup);

async function cancelledChild() {
  const f = await world.fixture();
  assert.equal((await f.execution.step(f.run, world.SIGNAL)).outcome.state, "yielded-delegation");
  const child = f.database.authority.runs.listChildren(f.run.envelope.runId)[0];
  assert.ok(child);
  const control = (type: "pause" | "cancel" | "rename" | "retry", expectedVersion: number) => {
    const commandId = randomUUID();
    assert.equal(f.execution.kernel.execute({ commandId, family: "run", type, source: "dashboard", requestedBy: "local-operator",
      requestedAt: f.clock.now().toISOString(), target: { runId: child.envelope.runId, expectedVersion },
      ...(type === "rename" ? { payload: { displayName: "Finished child" } } : {}) }).state, "applied");
    return commandId;
  };
  control("pause", 1);
  const cancelId = control("cancel", 2);
  const dependency = f.database.authority.dependencies.listByParentRun(f.run.envelope.runId).find(entry => entry.childRunId === child.envelope.runId);
  const terminal = f.database.authority.runResults.get(child.envelope.runId);
  assert.ok(dependency && terminal);
  const settlementId = lifecycleCommandId("delegation-settlement", { dependencyId: dependency.dependencyId,
    childRunId: child.envelope.runId, childAttempt: child.envelope.attempt, resultDigest: terminal.resultDigest });
  return { ...f, child, dependency, settlementId, control,
    cancellationId: lifecycleCommandId("operator-cancel", { commandId: cancelId, runId: child.envelope.runId }) };
}

it.each([false, true])("keeps three run revisions and authenticates the independent settlement with primed reads %s", async primed => {
  const f = await cancelledChild();
  const read = (renamed: boolean) => {
    if (primed) f.database.dashboard.summaryWorkflows();
    const journal = f.database.authority.lifecycleJournal;
    const rows = journal.runRevisions(f.child.envelope.runId);
    assert.deepEqual(rows.map(row => row.version), renamed ? [1, 2, 3, 4] : [1, 2, 3]);
    assert.deepEqual(rows.map(row => row.operation), renamed ? ["create", "pause", "transition", "transition"] : ["create", "pause", "transition"]);
    assert.equal(rows[2]?.commandId, f.cancellationId);
    assert.ok(rows.every((row, index) => row.position !== null && row.position > (rows[index - 1]?.position ?? 0)));
    const command = journal.getCommand(f.settlementId), audit = journal.findAuditByCommand(f.settlementId);
    assert.ok(command && "kind" in command && command.kind === "run-lifecycle" && command.operation === "delegation-settlement");
    assert.equal(DelegationSettlementRequestSchema.parse(command.request).dependencyId, f.dependency.dependencyId);
    assert.ok(audit && "kind" in audit && audit.kind === "run-lifecycle" && audit.result.kind === "run");
    assert.equal(audit.result.appliedVersion, 3);
    assert.deepEqual(audit.request, command);
    assert.equal(journal.findRunRevision(f.child.envelope.runId, 3)?.commandId, f.cancellationId);
    assert.equal(f.database.authority.runResults.getSettlement(f.child.envelope.runId, 3)?.run.version, 3);
  };
  read(false);
  f.database.withAuthorityReadSnapshot(() => read(false));
  f.control("rename", 3);
  read(true);
  f.database.withAuthorityReadSnapshot(() => read(true));
  f.control("retry", 4);
  read(true);
  f.database.withAuthorityReadSnapshot(() => read(true));
});

it.each(["missing audit", "wrong version", "wrong audit identity", "extra settlement", "orphan dependency", "wrong fingerprint", "wrong fence",
  "missing terminal settlement", "wrong dependency version", "wrong child attempt", "ambiguous audit"] as const)(
  "refuses %s in independent settlement evidence in ordinary and primed reads", async defect => {
    const f = await cancelledChild();
    assert.equal(f.database.authority.lifecycleJournal.runRevisions(f.child.envelope.runId).length, 3);
    if (defect === "extra settlement") f.database.withAuthorityTransaction(({ lifecycleJournal: journal }) => {
      const original = journal.getCommand(f.settlementId);
      assert.ok(original && "kind" in original && original.kind === "run-lifecycle");
      const previous = DelegationSettlementRequestSchema.parse(original.request);
      const resultDigest = "0".repeat(64);
      const commandId = lifecycleCommandId("delegation-settlement", { dependencyId: previous.dependencyId,
        childRunId: previous.runId, childAttempt: previous.childAttempt, resultDigest });
      const request = DelegationSettlementRequestSchema.parse({ ...previous, commandId, resultDigest });
      const command = { ...original, commandId: request.commandId, request, requestFingerprint: runLifecycleRequestFingerprint(original.operation, request) };
      journal.insertCommand(command);
      journal.insertAudit({ kind: "run-lifecycle", auditId: request.commandId, request: command,
        result: { kind: "run", runId: f.child.envelope.runId, appliedVersion: 3 }, completedAt: request.now });
    });
    using raw = new DatabaseSync(f.path);
    const protectedDamage = [
      ["missing audit", "command_audits_retained", /retained-evidence-required/u,
        "DELETE FROM command_audits WHERE command_id=?", [f.settlementId]],
      ["wrong audit identity", "command_audits_immutable", /retained-evidence-immutable/u,
        "UPDATE command_audits SET payload_json=json_set(payload_json,'$.auditId',?) WHERE command_id=?", [randomUUID(), f.settlementId]],
      ["missing terminal settlement", "run_results_owner_delete", /owner-deletion-required/u,
        "DELETE FROM run_results WHERE run_id=?", [f.child.envelope.runId]],
    ] as const;
    const damage = protectedDamage.find(([name]) => name === defect);
    if (damage) {
      const [, trigger, error, sql, values] = damage;
      const guard = raw.prepare("SELECT sql FROM sqlite_schema WHERE name=?").get(trigger)?.sql;
      assert.ok(typeof guard === "string");
      assert.throws(() => raw.prepare(sql).run(...values), error);
      assert.equal(f.database.authority.lifecycleJournal.runRevisions(f.child.envelope.runId).length, 3);
      editStoredProof(raw, trigger, sql, [...values]);
      assert.equal(raw.prepare("SELECT sql FROM sqlite_schema WHERE name=?").get(trigger)?.sql, guard);
    }
    if (defect === "ambiguous audit") raw.prepare(`INSERT INTO command_audits (id,command_id,code,payload_json,created_at)
      SELECT ?,command_id,code,json_set(payload_json,'$.auditId',?),created_at FROM command_audits WHERE command_id=?`)
      .run(randomUUID(), randomUUID(), f.settlementId);
    if (defect === "wrong version") raw.prepare("UPDATE commands SET outcome_json=json_set(outcome_json,'$.result.appliedVersion',4) WHERE id=?").run(f.settlementId);
    if (defect === "orphan dependency") raw.prepare("DELETE FROM delegation_dependencies WHERE id=?").run(f.dependency.dependencyId);
    if (defect === "wrong fingerprint") raw.prepare("UPDATE commands SET request_json=json_set(request_json,'$.requestFingerprint',?) WHERE id=?").run("0".repeat(64), f.settlementId);
    if (defect === "wrong fence") raw.prepare("UPDATE commands SET request_json=json_set(request_json,'$.fence.expectedVersion',99) WHERE id=?").run(f.settlementId);
    if (defect === "wrong dependency version") raw.prepare("UPDATE delegation_dependencies SET payload_json=json_set(payload_json,'$.version',99) WHERE id=?").run(f.dependency.dependencyId);
    if (defect === "wrong child attempt") raw.prepare("UPDATE commands SET request_json=json_set(request_json,'$.request.childAttempt',99) WHERE id=?").run(f.settlementId);
    assert.throws(() => f.database.authority.lifecycleJournal.runRevisions(f.child.envelope.runId));
    for (const primed of [false, true]) assert.throws(() => f.database.withAuthorityReadSnapshot(() => {
      if (primed) f.database.dashboard.summaryWorkflows();
      f.database.authority.lifecycleJournal.runRevisions(f.child.envelope.runId);
    }));
  });
