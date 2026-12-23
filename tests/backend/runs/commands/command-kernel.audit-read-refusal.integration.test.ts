import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, it } from "vitest";
import { z } from "zod";
import { createIntakeCommandResultQuery } from "../../../../src/backend/runs/queries/intake-command-result.js";
import { createStartCommandResultQuery } from "../../../../src/backend/runs/queries/start-command-result.js";
import { createWorkerCommandResultQuery } from "../../../../src/backend/runs/queries/worker-command-result.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { readDelegationCancellation } from "../../../../src/backend/storage/sqlite/delegation-authority.js";
import { authenticateStartPlanRun } from "../../../../src/backend/storage/sqlite/delegation-root-authority.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { canonicalInputSamples } from "../../../../src/models/workflow/canonical-input.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../src/models/workflow/presentation.js";
import { CommandAuditRecordSchema, CommandRequestSchema, type CommandAuditRecord } from "../../../../src/rules/commands/commands.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { bindWorkflowDelegationTargets } from "../../../../src/workflow-kit/workflow.js";
import { compileWorkflow, defineWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { defineWorkflowRole } from "../../../../src/workflow-kit/validation/module-role.js";
import { Plan1CanonicalInput, Plan1Input, Plan1Output, plan1Leaf, plan1Stores } from "../../../support/fixtures/plan1-operation-workflows.js";
import { canonicalChildExecution } from "../../../support/helpers/backend/canonical-child-execution.js";
import { createOcrReviewWorld } from "../../../support/helpers/backend/ocr-review-world.js";
import { createOnboardingRunWorld } from "../../../support/helpers/backend/onboarding-run-world.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";
import { foundationFixture } from "../../../support/helpers/database-foundation/fixtures.js";

const onboarding = createOnboardingRunWorld();
const ocr = createOcrReviewWorld();
const executor = createRunExecutorTestWorld();
afterEach(onboarding.cleanup);
afterEach(ocr.cleanup);
afterEach(executor.cleanup);
afterAll(onboarding.close);

function changeStoredAudit(database: AuthorityDatabase, path: string, commandId: string,
  change: (audit: CommandAuditRecord) => unknown): void {
  const audit = database.authority.commandAudits.findByCommand(commandId);
  assert.ok(audit);
  const changed = CommandAuditRecordSchema.parse(change(audit));
  assert.notDeepEqual(changed, audit);
  const raw = new DatabaseSync(path);
  try {
    const restoreTrigger = raw.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'command_audits_immutable'").get()?.sql;
    assert.ok(typeof restoreTrigger === "string");
    raw.exec("BEGIN");
    raw.exec("DROP TRIGGER command_audits_immutable");
    const update = raw.prepare("UPDATE command_audits SET payload_json = ? WHERE id = ?")
      .run(canonicalJsonStringify(changed), audit.auditId);
    assert.equal(update.changes, 1);
    raw.exec(restoreTrigger);
    raw.exec("COMMIT");
  } finally {
    raw.close();
  }
  assert.deepEqual(database.authority.commandAudits.findByCommand(commandId), changed);
}

function foreignResult(audit: CommandAuditRecord) {
  return { ...audit, result: { ...audit.result, commandId: randomUUID() } };
}

async function withRejectedCommand(
  command: Pick<z.input<typeof CommandRequestSchema>, "family" | "type" | "target"> & { payload?: unknown },
  check: (fixture: Pick<CommandAuditRecord, "request" | "result"> & { db: AuthorityDatabase; changeActor: () => void }) => void,
) {
  const f = await foundationFixture();
  try {
    const commandId = randomUUID(), now = f.clock.now().toISOString();
    const request = CommandRequestSchema.parse({
      ...command, commandId, requestedAt: now, requestedBy: "local-operator", source: "dashboard",
    });
    f.db.authority.commands.insert(request);
    const result: CommandAuditRecord["result"] = { state: "rejected", commandId: request.commandId, code: "invalid-state", message: "Fixture refusal" };
    f.db.authority.commandAudits.insert({ auditId: randomUUID(), request, result, completedAt: now, versionChanges: [], affectedDependencyIds: [] });
    const changeActor = () => changeStoredAudit(f.db, f.path, commandId, audit => ({
      ...audit, request: { ...audit.request, requestedBy: "other-actor" },
    }));
    check({ db: f.db, request, result, changeActor });
  } finally {
    await f.dispose();
  }
}

it("refuses the intake receipt whose audit request names another actor", async () => {
  const intakeSessionId = randomUUID();
  await withRejectedCommand({
    family: "intake", type: "validate-intake", target: { intakeSessionId, expectedVersion: 1 },
  }, ({ db, request, result, changeActor }) => {
    const intake = createIntakeCommandResultQuery(db);
    const read = () => intake(intakeSessionId, request.commandId);
    assert.deepEqual(read(), { state: "recorded", request, result, appliedVersion: null });

    changeActor();
    assert.throws(read, { message: "intake-command-result-request-mismatch" });
  });
});

it("refuses the worker-browser receipt whose audit request names another actor", async () => {
  await withRejectedCommand({
    family: "worker-browser", type: "retry-worker",
    target: { workerId: "person-lookup-1", lifetimeId: null, expectedVersion: 1, workflowId: "person-lookup" },
  }, ({ db, request, result, changeActor }) => {
    const worker = createWorkerCommandResultQuery(db, { resolve: id => id === "person-lookup" ? true : undefined });
    const read = () => worker(request.commandId);
    assert.deepEqual(read(), { state: "recorded", request, result });

    changeActor();
    assert.throws(read, { message: "worker-command-result-request-mismatch" });
  });
});

it("refuses the start receipt whose audit request names another actor", async () => {
  const hash = "a".repeat(64);
  await withRejectedCommand({
    family: "start", type: "start-run", target: { workflowId: "person-lookup", startPlanId: randomUUID(), expectedVersion: 1 },
    payload: { descriptorFingerprint: hash, configFingerprint: hash, ingressSchemaHash: hash, canonicalInputSchemaHash: hash, inputFingerprint: hash },
  }, ({ db, request, result, changeActor }) => {
    const start = createStartCommandResultQuery(db, { resolve: id => id === "person-lookup" ? true : undefined }, () => undefined);
    const read = () => start(request.commandId);
    assert.deepEqual(read(), { state: "recorded", request, result });

    changeActor();
    assert.throws(read, { message: "start-command-result-request-mismatch" });
  });
});

it("refuses delegation start authority whose stored audit result names another command", async () => {
  const f = await onboarding.fixture("unique", { dryRun: true });
  const run = f.start();
  const read = () => f.database.withAuthorityReadSnapshot(() => authenticateStartPlanRun(f.database.authority, run));
  const valid = read();
  assert.equal(valid.audit.result.commandId, valid.command.commandId);

  changeStoredAudit(f.database, f.profilePath, valid.command.commandId, foreignResult);
  assert.throws(read, { message: "delegation-root-command-authority-unavailable" });
});

it("refuses an OCR command receipt whose stored audit result names another command", async () => {
  const f = await ocr.fixture({ record: true });
  const command = f.command("correct-ocr-record", 1);
  assert.equal(f.canonical.kernel.execute(command).state, "applied");
  const read = () => f.sources.commandResult(f.run.envelope.runId, command.commandId);
  const valid = read();
  assert.ok(valid.state === "recorded");
  assert.equal(valid.result.commandId, command.commandId);

  changeStoredAudit(f.database, f.path, command.commandId, foreignResult);
  assert.throws(read, { message: "OCR_REVIEW_REFUSED" });
});

it("refuses a workbook row choice whose stored audit result names another command", async () => {
  const f = await onboarding.fixture("duplicate", { dryRun: true });
  const parked = f.park(f.start());
  const command = f.choice(parked);
  assert.equal(f.kernel.execute(command).state, "applied");
  const read = () => f.database.withAuthorityReadSnapshot(() => f.section(parked));
  const valid = read().referenceChoices?.[0]?.resolution;
  assert.ok(valid?.state === "resolved");
  assert.equal(valid.selected.rowId, "people-person");

  changeStoredAudit(f.database, f.profilePath, command.commandId, foreignResult);
  assert.throws(read, { code: "WORKBOOK_STORAGE_CORRUPT" });
});

it("refuses delegation cancellation authority whose stored audit result names another command", async () => {
  const f = await onboarding.fixture("unique", { dryRun: true });
  const run = f.start(), runId = run.envelope.runId, commandId = randomUUID();
  assert.equal(f.kernel.execute({ commandId, requestedAt: f.clock.now().toISOString(), requestedBy: "local-operator",
    source: "dashboard", family: "run", type: "cancel", target: { runId, expectedVersion: run.version } }).state, "applied");
  const read = () => f.database.withAuthorityReadSnapshot(() => readDelegationCancellation(f.database.authority, runId));
  assert.equal(read().cancelledBy, "operator");

  changeStoredAudit(f.database, f.profilePath, commandId, foreignResult);
  assert.throws(read, { message: "delegation-operator-source-unavailable" });
});

const Approval = z.strictObject({ approved: z.boolean() });

const { descriptor: approvalWorkflow } = compileWorkflow(defineWorkflow({
  id: "fixture-delegation-audit-approval", version: 1, code: "fda", label: "Synthetic approval", icon: "Search", category: "operations",
  input: Plan1Input, canonicalInput: Plan1CanonicalInput, inputSubject: "eid", surface: { shape: "single" },
  enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS, surfaces: {}, details: [],
  identity: { matchKey: input => input.emplId }, presentation: { title: () => "Synthetic approval" },
  scenarios: ["fixture-plan1/happy"], role: defineWorkflowRole({ kind: "standalone" }),
  steps: ({ gate, delegate, result }) => {
    const first = gate({ id: "first-approval", label: "First approval", result: Approval }, []);
    const last = gate({ id: "last-approval", label: "Last approval", result: Approval }, [first]);
    const child = delegate({ id: "child", target: { id: plan1Leaf.descriptor.id, input: Plan1Input, result: Plan1Output },
      edgeId: "child", cardinality: "one", await: "terminal", join: "one",
      policy: { onChildFailed: "fail-parent", cascadeCancel: "cascade", afterChildRetry: "resume-parent", visibility: "inline" } },
    [first, last], { bind: ({ input }) => input, deriveChildItemId: (_input, identity) => identity.canonicalItemId });
    return { steps: [[{ key: "first", label: "First approval" }, [first]], [{ key: "last", label: "Last approval" }, [last]],
      [{ key: "child", label: "Child" }, [child]]], result: result(Plan1Input, [], ({ input }) => input) };
  },
}));

it.each(["matching", "mismatched"] as const)("checks %s approval audit results before admitting a delegated child", async audit => {
  const descriptors = [approvalWorkflow, plan1Leaf.descriptor];
  bindWorkflowDelegationTargets(descriptors);
  const f = await executor.executorHarness({ descriptor: approvalWorkflow, stores: plan1Stores });
  const { database, clock, path } = f.authority;
  const execution = canonicalChildExecution(f.deps, database, path, id => descriptors.find(descriptor => descriptor.id === id));
  const run = execution.start(approvalWorkflow, canonicalInputSamples(Plan1CanonicalInput)[0], { dryRun: false });
  const runId = run.envelope.runId;
  const resolveGate = async (gateId: "first-approval" | "last-approval") => {
    assert.equal((await execution.step(run, executor.SIGNAL)).outcome.state, "parked-gate");
    const parked = database.authority.runs.get(runId);
    assert.ok(parked?.lifecycle.state === "parked-gate");
    assert.equal(parked.lifecycle.gateId, gateId);
    const commandId = randomUUID();
    assert.equal(execution.kernel.execute({ commandId, requestedAt: clock.now().toISOString(), requestedBy: "local-operator",
      source: "dashboard", family: "gate", type: "resolve-gate", target: { runId, gateId, expectedVersion: parked.version },
      payload: { result: { schemaHash: deriveSchemaHash(Approval, "output"), value: { approved: true } } } }).state, "applied");
    return commandId;
  };
  const first = await resolveGate("first-approval");
  await resolveGate("last-approval");
  if (audit === "mismatched") changeStoredAudit(database, path, first, foreignResult);

  const { outcome } = await execution.step(run, executor.SIGNAL);
  if (audit === "matching") {
    assert.equal(outcome.state, "yielded-delegation");
    assert.equal(database.authority.runs.listChildren(runId).length, 1);
  } else {
    assert.equal(outcome.state, "failed");
    assert.ok(database.authority.failures.listByRun(runId).some(failure => failure.summary.includes("delegation-approval-source-mismatch")));
    assert.deepEqual(database.authority.runs.listChildren(runId), []);
  }
});
