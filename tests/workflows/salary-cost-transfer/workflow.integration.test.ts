import { SctSubmissionProof } from "../../../src/models/ui/ucpath-salary-cost-transfer.js";
import { SubmitSct } from "../../../src/models/systems/ucpath/save-sct-phase.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createCommandKernel } from "../../../src/backend/runs/commands/command-kernel.js";
import { createWriteResolutionExecutor } from "../../../src/backend/runtime/writes/write-recovery.js";
import type { RunRecord } from "../../../src/models/run/record.js";
import type { Clock } from "../../../src/rules/time/clock.js";
import { NO_INTAKE_PROJECTIONS, UNSTORED_CONFIG_IDENTITY, UNWIRED_INTAKE_PARSER } from "../../support/fixtures/intake-kernel-seams.js";
import { testRunContinuation, testRunService } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { unusedWorkerPool } from "../../support/helpers/backend/unused-worker-pool.js";
import { AuthorityDatabase } from "../../support/helpers/synthetic-storage-admission.js";
import { afterEach, expect, it } from "vitest";
import { SCT_INPUT_EXAMPLE } from "../../../src/models/workflows/salary-cost-transfer/input.js";
import { descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { salaryCostTransferWorkflow } from "../../../src/workflows/salary-cost-transfer/workflow.js";
import { sctDriver } from "../../support/fixtures/salary-cost-transfer/driver.js";
import { createReferenceCheckWriteWorld } from "../../support/helpers/backend/reference-check-write-world.js";
import { sessionFactoryHarness } from "../../support/helpers/phase1f-executor-harness.js";

const world = createReferenceCheckWriteWorld();
afterEach(world.cleanup);
const { descriptor } = compileWorkflow(salaryCostTransferWorkflow);
async function fixture(options?: Parameters<typeof sctDriver>[0]) {
  const { driver, events } = sctDriver(options);
  const h = await world.fixture(descriptor, sessionFactoryHarness({ ucpath: () => driver }));
  const run = async (dryRun = false) => {
    const settled = await h.execute(h.start(SCT_INPUT_EXAMPLE, [], dryRun));
    const id = settled.envelope.runId, db = h.database.authority;
    return { settled, failures: db.failures.listByRun(id).map(f => f.summary), intents: db.writeIntents.listByRun(id), result: db.runResults.get(id)?.result.value };
  };
  return { h, run, events };
}
it("salary-cost-transfer/preview — selects payroll without probing or creating a draft", async () => {
  const f = await fixture();
  const result = await f.run(true);
  expect(result.failures).toEqual([]);
  expect(f.events).toEqual(["payroll"]);
  expect(result.intents).toEqual([]);
});
it("salary-cost-transfer/submitted — protects each phase and verifies Pending approval", async () => {
  const f = await fixture();
  const result = await f.run();
  expect(result.failures).toEqual([]);
  expect(result.result).toEqual({ state: "submitted", transactionId: "SCT900001", approval: "Pending" });
  expect(result.intents).toHaveLength(4);
  const again = await f.run();
  expect(f.events.filter(event => event === "payroll")).toHaveLength(2);
  expect(again.failures).toEqual([]);
  expect(again.result).toEqual(result.result);
  expect(f.events.filter(e => e.startsWith("commit-"))).toEqual(["commit-draft", "commit-run", "commit-validate", "commit-submit"]);
});
it("refuses a changed payroll row before reusing the prior draft for Run", async () => {
  const f = await fixture({ rowDrift: true });
  expect((await f.run()).failures).toEqual([]);
  const before = f.events.length;
  const again = await f.run();
  expect(again.settled.lifecycle).toMatchObject({ state: "terminal", outcome: "failed" });
  expect(again.failures.join(" ")).toContain("ucpath/save-sct-draft retained proof does not match the current request");
  expect(again.intents).toEqual([]);
  expect(f.events.slice(before)).toEqual(["payroll"]);
});
it.each(["draft", "run", "validate", "submit"] as const)("parks a lost %s response without a second action", async lost => {
  const f = await fixture({ lost });
  const result = await f.run();
  expect(result.settled.lifecycle.state).toBe("parked-write");
  expect(f.events.filter(e => e === "commit-" + lost)).toHaveLength(1);
  expect(result.intents.filter(i => i.status === "parked")).toHaveLength(1);
  const held = resolveWrite(f.h.database, f.h.clock, result.settled, "resolve-write-absent");
  assert.ok(held.state === "rejected" && held.code === "policy-refused");
  expect(held.message).toContain("empty search");
  expect(f.h.current(result.settled)).toEqual(result.settled);
  expect(f.h.database.authority.writeIntents.listByRun(result.settled.envelope.runId)).toEqual(result.intents);
  await expect(f.run()).rejects.toThrow(/active-run-exists/u);
});
it.each(["wrongPerson", "wrongRecord"] as const)("refuses %s before Save", async key => {
  const f = await fixture({ [key]: true });
  const result = await f.run();
  expect(result.failures.length).toBeGreaterThan(0);
  expect(f.events).not.toContain("commit-draft");
});
it("parks a conflicting verification without starting redistribution", async () => {
  const f = await fixture({ mismatch: true });
  const result = await f.run();
  expect(result.settled.lifecycle.state).toBe("parked-write");
  expect(f.events).not.toContain("commit-run");
});
it("cancels before acquiring the payroll session", async () => {
  const f = await fixture();
  const pending = f.h.start(SCT_INPUT_EXAMPLE, []);
  f.h.cancel(pending);
  expect(f.h.current(pending).lifecycle).toMatchObject({ state: "terminal", outcome: "cancelled" });
  expect(f.events).toEqual([]);
});
function resolveWrite(database: AuthorityDatabase, clock: Clock, parked: RunRecord, type: "recheck-write" | "resolve-write-absent") {
  assert.ok(parked.lifecycle.state === "parked-write");
  const intent = database.authority.writeIntents.get(parked.lifecycle.writeIntentId);
  assert.ok(intent?.status === "parked");
  const descriptors = { resolve: (id: string) => id === descriptor.id ? descriptor : undefined };
  const ids = { uuid: randomUUID };
  const kernel = createCommandKernel({
    authority: database, lifecycle: testRunService(database, clock), clock, ids, appVersion: "0.1.0",
    descriptors, configIdentity: UNSTORED_CONFIG_IDENTITY, intakeParser: UNWIRED_INTAKE_PARSER,
    intakeProjections: NO_INTAKE_PROJECTIONS, workerRuntime: { pool: unusedWorkerPool() },
    writeResolution: createWriteResolutionExecutor({ ids, descriptors,
      continuation: testRunContinuation(database, clock) }),
  });
  return kernel.execute({
    commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: "local-operator",
    source: "dashboard", family: "run", type,
    target: { runId: parked.envelope.runId, expectedVersion: parked.version, writeIntentId: intent.writeIntentId,
      intentGeneration: intent.generation, writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest },
    payload: { occurrenceKeyDigest: intent.idempotencyKeyDigest },
  });
}

it("rechecks an interrupted Save against the saved draft without repeating it", async () => {
  const f = await fixture({ lost: "draft" });
  const { settled } = await f.run();
  expect(resolveWrite(f.h.database, f.h.clock, settled, "recheck-write").state).toBe("applied");
  const recovered = await f.h.execute(settled);
  expect(recovered.lifecycle).toMatchObject({ state: "terminal", outcome: "done" });
  expect(f.events.filter(e => e.startsWith("commit-"))).toEqual(["commit-draft", "commit-run", "commit-validate", "commit-submit"]);
});

it("holds a lost Save after an empty recheck without admitting another action", async () => {
  const f = await fixture({ lost: "draft", emptyRecheck: true });
  const { settled, intents } = await f.run();
  expect(resolveWrite(f.h.database, f.h.clock, settled, "recheck-write").state).toBe("applied");
  const held = await f.h.execute(settled);
  expect(held.lifecycle.state).toBe("parked-write");
  const parked = intents.find(intent => intent.status === "parked");
  assert.ok(parked);
  expect(f.h.database.authority.writeIntents.listByRun(settled.envelope.runId)).toMatchObject([{
    status: "parked", writeIntentId: parked.writeIntentId, generation: parked.generation, currentAttemptId: parked.currentAttemptId,
    bindingProofDigest: parked.bindingProofDigest,
  }]);
  expect(f.events.filter(event => event.startsWith("commit-"))).toEqual(["commit-draft"]);
  expect(f.events.at(-1)).toBe("probe-draft");
});

it.each(["run", "validate", "submit"] as const)("authenticates prior receipts before recovering %s once", async lost => {
  const f = await fixture({ lost });
  const { settled, intents } = await f.run();
  const parked = intents.find(intent => intent.status === "parked");
  assert.ok(parked);
  const offset = f.events.length;
  expect(resolveWrite(f.h.database, f.h.clock, settled, "recheck-write").state).toBe("applied");
  const recovered = await f.h.execute(settled);
  expect(recovered.lifecycle).toMatchObject({ state: "terminal", outcome: "done" });
  expect(f.events[offset]).toBe("probe-" + lost);
  expect(f.events.filter(event => event === "payroll")).toHaveLength(1);
  expect(f.events.filter(event => event.startsWith("commit-"))).toEqual(["commit-draft", "commit-run", "commit-validate", "commit-submit"]);
  const writes = f.h.database.authority.writeIntents;
  for (const prior of intents.filter(intent => intent.status === "committed")) expect(writes.get(prior.writeIntentId)).toEqual(prior);
  expect(writes.get(parked.writeIntentId)).toMatchObject({ status: "committed", currentAttemptId: parked.currentAttemptId,
    generation: parked.generation, bindingProofDigest: parked.bindingProofDigest, resolution: { decision: "present" } });
});

it.each(["run", "validate", "submit"] as const)("holds %s without a probe when an earlier confirmation is missing", async lost => {
  const f = await fixture({ lost });
  const { settled, intents } = await f.run();
  const parked = intents.find(intent => intent.status === "parked");
  assert.ok(parked);
  const before = [...f.events];
  const db = f.h.database;
  expect(resolveWrite(db, f.h.clock, settled, "recheck-write").state).toBe("applied");
  const transaction = db.withAuthorityTransaction.bind(db);
  db.withAuthorityTransaction = work => transaction(repositories => work({ ...repositories,
    writeIntents: { ...repositories.writeIntents, getPublication: () => undefined },
  }));
  const held = await f.h.execute(settled);
  expect(held.lifecycle).toMatchObject({ state: "parked-write", writeIntentId: parked.writeIntentId });
  const original = db.authority.writeIntents.get(parked.writeIntentId);
  assert.ok(original?.status === "parked" && original.recheck === undefined);
  expect(original.currentAttemptId).toBe(parked.currentAttemptId);
  expect(original.generation).toBe(parked.generation);
  expect(f.events).toEqual(before);
});

it.each(["missing", "extra", "stale"] as const)("keeps Submit parked on a %s redistribution member", async damage => {
  const f = await fixture({ lost: "submit", damage });
  const { settled, intents } = await f.run();
  const parked = intents.find(intent => intent.status === "parked");
  assert.ok(parked);
  const offset = f.events.length;
  expect(resolveWrite(f.h.database, f.h.clock, settled, "recheck-write").state).toBe("applied");
  const held = await f.h.execute(settled);
  expect(held.lifecycle).toMatchObject({ state: "parked-write", writeIntentId: parked.writeIntentId });
  expect(f.events.slice(offset)).toEqual(["probe-submit"]);
  expect(f.h.database.authority.writeIntents.get(parked.writeIntentId)).toMatchObject({
    status: "parked", currentAttemptId: parked.currentAttemptId, generation: parked.generation, bindingProofDigest: parked.bindingProofDigest,
  });
});

it.each(["validate", "submit"] as const)("parks the UCPath service error during %s without a second click", async serviceError => {
  const f = await fixture({ serviceError });
  const result = await f.run();
  expect(result.settled.lifecycle.state).toBe("parked-write");
  expect(f.events.filter(event => event === "commit-" + serviceError)).toHaveLength(1);
  if (serviceError === "validate") expect(f.events).not.toContain("commit-submit");
});
it("stops before staging when no trustworthy draft search exists", async () => {
  const f = await fixture({ unknown: true });
  const result = await f.run();
  expect(result.failures.length).toBeGreaterThan(0);
  expect(result.intents).toEqual([]);
  expect(f.events).toEqual(["payroll", "probe-draft"]);
});

it("reopens all four receipts with every payroll member and reconstructs the validated submission", async () => {
  const f = await fixture();
  const { settled, intents } = await f.run();
  assert.equal(intents.length, 4);
  f.h.closeDatabase();
  const reopened = AuthorityDatabase.open({ path: f.h.path, busyTimeoutMs: 250, migrationOwner: "transfer-reopen" }, { clock: f.h.clock });
  try {
    const stored = reopened.authority.writeIntents.listByRun(settled.envelope.runId);
    expect(stored).toEqual(intents);
    const submitted = stored.find(intent => intent.taskId === SubmitSct.id);
    assert.ok(submitted?.status === "committed");
    const completion = SubmitSct.writeSafety.completion;
    expect(submitted.completionProof.schemaHash).toBe(deriveSchemaHash(completion.proofSchema, "output"));
    const proof = SctSubmissionProof.parse(submitted.completionProof.value);
    expect(SubmitSct.output.parse(completion.outputFromProof(proof))).toEqual({ receipt: proof });
    const { validation } = proof;
    const { run } = validation;
    const actions = descriptorRuntimeNodes(descriptor).filter(node => node.kind === "transaction");
    const receipts = [run.draft, run, validation, proof];
    expect(actions).toHaveLength(receipts.length);
    for (const [index, { commit: { uses: task } }] of actions.entries()) {
      const receipt = receipts[index];
      const intent = stored.find(row => row.taskId === task.id);
      assert.ok(intent?.status === "committed");
      const contract = task.writeSafety.completion;
      expect(intent.completionProof.schemaHash).toBe(deriveSchemaHash(contract.proofSchema, "output"));
      const parsed = contract.proofSchema.parse(intent.completionProof.value);
      expect(parsed).toEqual(receipt);
      const output: unknown = Reflect.apply(contract.outputFromProof, undefined, [parsed]);
      expect(task.output.parse(output)).toEqual({ receipt });
    }
    expect(proof.validation.run.groups).toEqual([
      { groupId: "A", rowIds: ["9"], dates: ["10/10/2026"] },
      { groupId: "B", rowIds: ["7"], dates: ["09/26/2026"] },
    ]);
    expect(proof.validation.run.draft.selection.selectedRows.map(row => row.rowId)).toEqual(["7", "9"]);
    expect(proof.validation.choices.map(choice => choice.groupId)).toEqual(["A", "B"]);
    expect(proof.approval).toBe("Pending");
  } finally { reopened.close(); }
});
