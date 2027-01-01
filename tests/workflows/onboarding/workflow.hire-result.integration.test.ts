import * as workflow from "../../../src/workflow-kit/workflow.js";
import { createOnboardingRunWorld } from "../../support/helpers/backend/onboarding-run-world.js";
import { CommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { afterAll, afterEach, it, vi } from "vitest";
import { createOnboardingWriteWorld, hireOnlyDescriptor } from "../../support/helpers/backend/onboarding-write-world.js";
import { validateCompletedTransactionContinuations } from "../../../src/backend/runs/start/transaction-continuation.js";
import { TransactionOutcomeSchema } from "../../../src/rules/write-safety/write-safety-primitives.js";
import { deriveWriteAuthorityReason } from "../../../src/rules/write-safety/write-authority-reason.js";
import { SearchPersonMatchOutputSchema } from "../../../src/models/systems/ucpath/search-person-match.js";
import { UcpathCreateHire } from "../../../src/models/systems/ucpath/create-hire.js";
import { WorkbookBatchResultSchema } from "../../../src/models/processing/workbooks/read-result.js";
import { I9CreateRemoteRecord } from "../../../src/models/systems/i9/create-remote-record.js";
import { UCPATH_HIRE_PROOF_EXAMPLE, UcpathHireProofSchema } from "../../../src/models/ui/ucpath-hire.js";
import { ONBOARDING_INPUT_EXAMPLE } from "../../../src/models/workflows/onboarding/input.js";
import { OnboardingReadHirePlan } from "../../../src/models/workflows/onboarding/read-hire-plan.js";
import { ONBOARDING_WRITE_REVIEW_GATE, OnboardingReadWritePlan } from "../../../src/models/workflows/onboarding/read-write-plan.js";
import { OnboardingResultSchema } from "../../../src/models/workflows/onboarding/result.js";
import { EidSchema } from "../../../src/rules/identity/ids.js";
import { compileWorkflow, type AnyWorkflowDefinition } from "../../../src/workflow-kit/workflow-definition.js";
import { workflowTerminalResultExecution } from "../../../src/workflow-kit/workflow.js";
import { registration } from "../../../src/workflows/onboarding/index.js";

const { descriptor } = compileWorkflow(registration.definition);
const terminal = workflowTerminalResultExecution(descriptor);
const plan = OnboardingReadHirePlan.example;
const writePlan = OnboardingReadWritePlan.example;

it("keeps Master needs review when one row in the result batch was refused", () => {
  const rosterAccess = WorkbookBatchResultSchema.parse({
    state: "batch-recorded",
    rows: [
      { libraryId: "master", sheetId: "people", rowId: "person", state: "recorded", operationId: "results", receiptState: "applied" },
      { libraryId: "copy", sheetId: "people", rowId: "person", state: "refused", code: "WORKBOOK_VERSION_CONFLICT", message: "The copy changed" },
    ],
  });
  const scope = {
    input: ONBOARDING_INPUT_EXAMPLE,
    outputs: {
      "hire-plan": plan,
      "write-plan": writePlan,
      "hire-create": { disposition: "committed", output: { receipt: UCPATH_HIRE_PROOF_EXAMPLE } },
      "hire-receipt": UCPATH_HIRE_PROOF_EXAMPLE,
      "i9-remote-create": { output: I9CreateRemoteRecord.example },
      "master-results": rosterAccess,
    },
  };
  const result = OnboardingResultSchema.parse(terminal.parseResult(terminal.derive(scope)));
  assert.equal(result.state, "master-review-required");
  assert.equal(descriptor.outcomeProjection?.cases.find(({ value }) => value === result.state)?.label, "Master needs review");
  assert.deepEqual(result.rosterAccess, rosterAccess);
  for (const change of [{ action: "REH" }, { transactionId: "T009000002" }, { profileId: "900003" }]) {
    const altered = { ...scope, outputs: { ...scope.outputs, "hire-receipt": { ...UCPATH_HIRE_PROOF_EXAMPLE, ...change } } };
    assert.throws(() => terminal.derive(altered), /hire-result-receipt-mismatch/u);
  }
});

it("uses the same terminal schema and refuses unproven concurrent hire receipts in both workflow definitions", () => {
  const proof = registration.proofs.find(({ definition }) => definition.id === "onboarding-hire-writes");
  assert.ok(proof);
  const proofDefinition: AnyWorkflowDefinition = proof.definition;
  const harness = workflowTerminalResultExecution(compileWorkflow(proofDefinition).descriptor);
  assert.equal(harness.schemaHash, terminal.schemaHash);
  assert.deepEqual(harness.dependencies, terminal.dependencies);

  const emplId = EidSchema.parse("10800000");
  const subject = { state: "existing-person", person: { emplId, name: writePlan.hire.expectedName } };
  const filed = UcpathHireProofSchema.parse({ ...UCPATH_HIRE_PROOF_EXAMPLE, profileId: null, emplId });
  const receipt = UcpathHireProofSchema.parse({ ...filed, approvalStatus: "Approved" });
  const rosterAccess = { state: "recorded", operationId: "results", libraryId: "master", version: 2, receiptState: "applied" };
  const scope = {
    input: { ...ONBOARDING_INPUT_EXAMPLE, mode: "rehire" as const },
    outputs: {
      "hire-plan": plan,
      "write-plan": OnboardingReadWritePlan.output.parse({ ...writePlan, hire: { ...writePlan.hire, mode: "rehire", emplId }, subject, i9: null }),
      "concurrent-hire-create": { disposition: "already-present", output: { receipt: filed } },
      "concurrent-hire-receipt": receipt,
      "concurrent-master-results": rosterAccess,
    },
  };
  assert.throws(() => terminal.derive(scope), /hire-result-receipt-mismatch/u);
  assert.throws(() => harness.derive(scope), /hire-result-receipt-mismatch/u);
});

const { harness: hireHarness, cleanup } = createOnboardingWriteWorld({ hireOnly: true });
afterEach(cleanup);
const hire = UcpathCreateHire.input.parse({ ...writePlan.hire, comments: writePlan.comments, profileId: UCPATH_HIRE_PROOF_EXAMPLE.profileId });

it("admits matching continuation evidence and refuses equally retained historical REH evidence without mutation", async () => {
  const h = await hireHarness({}, {});
  const run = await h.run(false, { ...h.example, hire });
  assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done");
  const { workflow, itemId, runId, attempt } = run.envelope;
  const repositories = h.database.authority;
  const { runCheckpoints, writeIntents } = repositories;
  const checkpoints = runCheckpoints.listByRunAttempt(workflow, itemId, runId, attempt);
  const point = checkpoints.find(checkpoint => checkpoint.nodeId === "hire-create");
  const [intent] = writeIntents.listByRun(runId);
  assert.equal(point?.nodeId, "hire-create");
  assert.ok(point && intent?.status === "committed");
  const outcome = TransactionOutcomeSchema.parse(point.output.value);
  assert.ok(outcome.disposition === "committed");
  const receipt = UcpathHireProofSchema.parse({ ...UcpathHireProofSchema.parse(outcome.proof.value), action: "REH" });
  const proof = { ...outcome.proof, value: receipt };
  const output = { ...outcome.output, value: { receipt } };
  const historicalPoint = { ...point, output: { ...point.output, value: { ...outcome, proof, output } } };
  const historicalIntent = { ...intent, completionProof: proof };
  const historical = {
    ...repositories,
    runCheckpoints: { ...runCheckpoints, listByRunAttempt: () => checkpoints.map(checkpoint => checkpoint === point ? historicalPoint : checkpoint),
      get: (...args: Parameters<typeof runCheckpoints.get>) => {
        const checkpoint = runCheckpoints.get(...args);
        return checkpoint?.nodeId === "hire-create" ? historicalPoint : checkpoint;
      } },
    writeIntents: { ...writeIntents, listByRun: () => [historicalIntent], listByBusinessKey: () => [historicalIntent],
      findByPermanentKey: () => historicalIntent },
  };
  const events = h.hire.events.slice();
  const attempts = repositories.writeAttempts.listByIntent(intent.writeIntentId);
  assert.deepEqual(validateCompletedTransactionContinuations(repositories, hireOnlyDescriptor, run), new Set(["hire-create"]));
  assert.throws(() => validateCompletedTransactionContinuations(historical, hireOnlyDescriptor, run), /retained proof does not match the current request/u);
  assert.deepEqual(runCheckpoints.listByRunAttempt(workflow, itemId, runId, attempt), checkpoints);
  assert.deepEqual(writeIntents.listByRun(runId), [intent]);
  assert.deepEqual(repositories.writeAttempts.listByIntent(intent.writeIntentId), attempts);
  assert.deepEqual(repositories.runs.get(runId), run);
  assert.deepEqual(h.hire.events, events);
});

it("refuses changed hire requests in preview, admission and checkpoint replay without moving the original receipt", async () => {
  const h = await hireHarness({}, {});
  const input = { ...h.example, hire };
  const first = await h.run(false, input);
  assert.ok(first.lifecycle.state === "terminal" && first.lifecycle.outcome === "done");
  const { workflow, itemId, runId } = first.envelope;
  const { writeIntents, runCheckpoints, writeAttempts } = h.database.authority;
  const [original] = writeIntents.listByRun(runId);
  assert.ok(original?.status === "committed");
  const checkpoint = runCheckpoints.latest(workflow, itemId, "hire-create");
  assert.equal(checkpoint?.runId, runId);
  const attempts = writeAttempts.listByIntent(original.writeIntentId);
  const events = h.hire.events.slice();
  for (const change of [{ profileId: "900003" }, { mode: "rehire", emplId: "10800000", profileId: null }]) {
    const changed = { ...input, hire: UcpathCreateHire.input.parse({ ...hire, ...change }) };
    for (const rejected of [await h.run(true, changed), await h.run(false, changed), await h.run(false, changed, itemId)]) {
      assert.ok(rejected.lifecycle.state === "terminal" && rejected.lifecycle.outcome === "failed");
      assert.deepEqual(writeIntents.listByRun(rejected.envelope.runId), []);
    }
  }
  assert.deepEqual(runCheckpoints.latest(workflow, itemId, "hire-create"), checkpoint);
  const preview = await h.run(true, input);
  assert.ok(preview.lifecycle.state === "terminal" && preview.lifecycle.outcome === "done");
  const reuse = await h.run(false, input);
  assert.ok(reuse.lifecycle.state === "terminal" && reuse.lifecycle.outcome === "done");
  const linked = runCheckpoints.latest(workflow, reuse.envelope.itemId, "hire-create");
  assert.equal(linked?.output.reusedWrite?.writeIntentId, original.writeIntentId);
  assert.deepEqual(writeIntents.get(original.writeIntentId), original);
  assert.deepEqual(writeAttempts.listByIntent(original.writeIntentId), attempts);
  assert.deepEqual(h.hire.events, events);
});

it("reuses an observed hire only for its verified profile and never submits on a conflicting observation", async () => {
  const { kind: _kind, source: _source, ...row } = UCPATH_HIRE_PROOF_EXAMPLE;
  const h = await hireHarness({}, { rows: [row] });
  const input = { ...h.example, hire };
  const changed = { ...input, hire: { ...hire, profileId: "900003" } };
  const conflict = await h.run(false, changed);
  assert.ok(conflict.lifecycle.state === "terminal" && conflict.lifecycle.outcome === "failed");
  const first = await h.run(false, input);
  assert.ok(first.lifecycle.state === "terminal" && first.lifecycle.outcome === "done");
  const { writeIntents } = h.database.authority;
  const read = () => writeIntents.findByPermanentKey("ucpath", UcpathCreateHire.writeSafety.idempotency.key(hire));
  const original = read();
  assert.ok(original?.status === "observed-present");
  const refused = await h.run(false, changed);
  assert.ok(refused.lifecycle.state === "terminal" && refused.lifecycle.outcome === "failed");
  const matched = await h.run(false, input);
  assert.ok(matched.lifecycle.state === "terminal" && matched.lifecycle.outcome === "done");
  assert.deepEqual(read(), original);
  assert.deepEqual(h.hire.events, ["probe:hire", "probe:hire"]);
});

it("preserves a parked hire and its attempt when a different profile requests the same event", async () => {
  const h = await hireHarness({}, { submitFailure: new Error("synthetic lost hire response") });
  const first = await h.run(false, { ...h.example, hire });
  assert.ok(first.lifecycle.state === "parked-write");
  const { writeIntents, writeAttempts } = h.database.authority;
  const original = writeIntents.get(first.lifecycle.writeIntentId);
  assert.ok(original?.status === "parked");
  const attempts = writeAttempts.listByIntent(original.writeIntentId);
  const events = h.hire.events.slice();
  assert.equal(events.filter(event => event === "commit:hire").length, 1);
  for (const dry of [true, false]) {
    const refused = await h.run(dry, { ...h.example, hire: { ...hire, profileId: "900003" } });
    assert.ok(refused.lifecycle.state === "terminal" && refused.lifecycle.outcome === "failed");
  }
  assert.deepEqual(writeIntents.get(original.writeIntentId), original);
  assert.deepEqual(writeAttempts.listByIntent(original.writeIntentId), attempts);
  assert.deepEqual(h.hire.events, events);
});

const runWorld = createOnboardingRunWorld();
afterAll(runWorld.close);
afterEach(runWorld.cleanup);
afterEach(() => vi.restoreAllMocks());

it("holds the exact already-attempted concurrent hire UNKNOWN without a probe when its recheck prerequisites are unproved", async () => {
  const person = { emplId: EidSchema.parse("10800000"), name: "Hire, Fixture" };
  const personMatch = { hits: [person], confirmed: [person], dropped: [] };
  const h = await runWorld.executionFixture(false, { match: "unique", mode: "rehire", personMatch, ssn: "123-45-6789" });
  const root = h.start(), before = h.library.read(h.id), signal = new AbortController().signal;
  const readNodes = workflow.descriptorRuntimeNodes;
  const nodes = readNodes(h.descriptor);
  const historical = nodes.map(node => node.kind === "transaction" && node.id === "concurrent-hire-create"
    ? { ...node, prepare: { ...node.prepare, bind: (scope: Parameters<typeof node.prepare.bind>[0]) => ({ ...UcpathCreateHire.input.parse(node.commit.bind(scope)), previewOnly: true }) } }
    : node);
  const submit = vi.spyOn(h.hire, "submitHire");
  const simulatedPreviousPreparation = vi.spyOn(workflow, "descriptorRuntimeNodes").mockImplementation(value => value === h.descriptor ? historical : readNodes(value));
  let run;
  try { ({ run } = await h.rawExecution.execute(root, signal)); }
  finally { simulatedPreviousPreparation.mockRestore(); }
  assert.ok(run?.lifecycle.state === "parked-write");
  const { gateResults, runCheckpoints, writeIntents, writeAttempts } = h.database.authority;
  assert.deepEqual(gateResults.listByRun(root.envelope.runId).filter(row => String(row.gateId) === "hire-review"), []);
  const checkpoints = runCheckpoints.listByItem(h.descriptor.id, root.envelope.itemId).filter(row => row.runId === root.envelope.runId);
  assert.deepEqual(checkpoints.find(row => row.nodeId === "hire-subject")?.output.value, { state: "existing-person", person, matchedBy: "name-dob-ssn" });
  const plan = OnboardingReadWritePlan.output.parse(checkpoints.find(row => row.nodeId === "write-plan")?.output.value);
  assert.equal(plan.hire.mode, "rehire"); assert.equal(plan.hire.emplId, person.emplId);
  const intents = writeIntents.listByRun(root.envelope.runId);
  assert.equal(intents.length, 1);
  const [intent] = intents;
  assert.ok(intent?.status === "parked");
  assert.equal(intent.taskId, "ucpath/create-hire");
  assert.equal(intent.writeIntentId, run.lifecycle.writeIntentId);
  assert.equal(intent.generation, run.lifecycle.intentGeneration);
  assert.equal(intent.parkedCode, "unknown");
  assert.equal(intent.authorityReason.code, "post-click-verifier-unknown");
  const attempts = writeAttempts.listByIntent(intent.writeIntentId);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0]?.outcome.state, "parked");
  assert.equal(h.hire.events.at(-1), "probe:hire");
  const originalReceipt = { transactionId: "T009000001", approvalStatus: "Pending", action: "HIR", emplId: person.emplId, profileId: null,
    displayedName: person.name, effectiveDate: plan.hire.employee.effectiveDate, positionNumber: plan.hire.employee.positionNumber,
    email: plan.hire.employee.email, dob: plan.hire.employee.dob, detailVerified: true };
  assert.deepEqual(h.hire.rows, [originalReceipt]);
  const callback: unknown = await submit.mock.results[0]?.value;
  assert.deepEqual(callback, UcpathHireProofSchema.parse({ ...originalReceipt, kind: "ucpath-hire", source: "ss-smart-hr-detail-read" }));
  assert.deepEqual(h.repository.runOperations(root.envelope.runId), []);
  assert.deepEqual(h.library.read(h.id), before);
  const hireEvents = h.hire.events.slice();
  const recheck = h.rawExecution.kernel.execute(CommandRequestSchema.parse({ commandId: randomUUID(), requestedAt: h.clock.now().toISOString(),
    requestedBy: "local-operator", source: "dashboard", family: "run", type: "recheck-write", target: {
      runId: run.envelope.runId, expectedVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation,
      writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest,
    }, payload: { occurrenceKeyDigest: intent.idempotencyKeyDigest } }));
  assert.equal(recheck.state, "applied");
  const queued = h.database.authority.runs.get(root.envelope.runId); assert.ok(queued);
  const authorityTransaction = h.database.withAuthorityTransaction;
  const readAuthority = authorityTransaction.bind(h.database);
  let missingWritePlanRead = false;
  h.database.withAuthorityTransaction = work => readAuthority(repositories => work({
    ...repositories,
    runCheckpoints: { ...repositories.runCheckpoints, get: key => {
      if (key.nodeId !== "write-plan" || key.itemId !== root.envelope.itemId) return repositories.runCheckpoints.get(key);
      missingWritePlanRead = true;
      return undefined;
    } },
  }));
  let outcome;
  try { outcome = await h.rawExecution.execute(queued, signal); }
  finally { h.database.withAuthorityTransaction = authorityTransaction; }
  assert.equal(missingWritePlanRead, true);
  assert.ok(outcome.run?.lifecycle.state === "parked-write");
  const retained = writeIntents.get(intent.writeIntentId);
  assert.ok(retained?.status === "parked");
  assert.equal(retained.parkedCode, "unknown");
  assert.deepEqual(retained.authorityReason, deriveWriteAuthorityReason("recovery-probe-unknown", "authority-row", "recheck-prerequisite-unproved"));
  assert.deepEqual(h.hire.events, hireEvents);
  assert.equal(retained.generation, intent.generation);
  assert.equal(retained.currentAttemptId, intent.currentAttemptId);
  assert.equal(retained.bindingProofDigest, intent.bindingProofDigest);
  assert.deepEqual(retained.bindingProof, intent.bindingProof);
  assert.equal(retained.idempotencyKeyDigest, intent.idempotencyKeyDigest);
  assert.deepEqual(writeAttempts.listByIntent(intent.writeIntentId), attempts);
  assert.deepEqual(h.hire.rows, [originalReceipt]);
  assert.equal(submit.mock.calls.length, 1);
  assert.deepEqual(await submit.mock.results[0]?.value, callback);
  assert.equal(h.hire.events.filter(event => event === "commit:hire").length, 1);
  assert.deepEqual(h.i9.events, []);
  assert.equal(runCheckpoints.listByItem(h.descriptor.id, root.envelope.itemId).some(row => ["concurrent-hire-create", "concurrent-hire-receipt", "concurrent-master-results"].includes(row.nodeId)), false);
  assert.deepEqual(h.repository.runOperations(root.envelope.runId), []);
  assert.deepEqual(h.library.read(h.id), before);
});

it.each(["new-hire", "rehire"] as const)("refuses an unprovable exact existing-person filing in %s mode before any attempt", async mode => {
  const person = { emplId: EidSchema.parse("10800000"), name: "Hire, Fixture" };
  const personMatch = SearchPersonMatchOutputSchema.parse({ hits: [person], confirmed: [person], dropped: [] });
  const h = await runWorld.executionFixture(false, { match: "unique", mode, personMatch, ssn: "123-45-6789" });
  const root = h.start(), before = h.library.read(h.id);
  const { run } = await h.rawExecution.execute(root, new AbortController().signal);
  assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
  const { failures, gateResults, runCheckpoints, writeIntents } = h.database.authority;
  assert.equal(failures.listByRun(root.envelope.runId)[0]?.code, mode === "new-hire" ? "ONBOARDING_REHIRE_REQUIRED" : "UCPATH_CONCURRENT_HIRE_UNVERIFIED");
  assert.deepEqual(gateResults.listByRun(root.envelope.runId).filter(row => String(row.gateId) === "hire-review"), []);
  const checkpoints = runCheckpoints.listByItem(h.descriptor.id, root.envelope.itemId).filter(row => row.runId === root.envelope.runId);
  if (mode === "rehire") {
    assert.deepEqual(checkpoints.find(row => row.nodeId === "hire-subject")?.output.value, { state: "existing-person", person, matchedBy: "name-dob-ssn" });
    const plan = OnboardingReadWritePlan.output.parse(checkpoints.find(row => row.nodeId === "write-plan")?.output.value);
    assert.equal(plan.hire.mode, "rehire"); assert.equal(plan.hire.emplId, person.emplId);
  } else assert.equal(checkpoints.some(row => ["hire-subject", "write-plan"].includes(row.nodeId)), false);
  assert.equal(checkpoints.some(row => ["concurrent-hire-create", "concurrent-hire-receipt", "concurrent-master-results"].includes(row.nodeId)), false);
  assert.deepEqual(writeIntents.countDryRunEvidenceByRun(root.envelope.runId), { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 });
  assert.deepEqual(h.i9.events, []);
  assert.equal(h.hire.events.filter(event => event === "commit:hire").length, 0);
  assert.equal(h.hire.events.some(event => event.startsWith("prepare:hire:")), false);
  assert.deepEqual(h.hire.rows, []);
  assert.deepEqual(h.repository.runOperations(root.envelope.runId), []);
  assert.deepEqual(h.library.read(h.id), before);
});

it("holds the reviewed existing person before any hire intent or roster patch", async () => {
  const chosen = { emplId: EidSchema.parse("10800000"), name: "Hire, Fixture" };
  const other = { emplId: EidSchema.parse("10800001"), name: "Other, Person" };
  const personMatch = { hits: [chosen, other], confirmed: [],
    dropped: [{ ...chosen, reason: "No Person Org record" }, { ...other, reason: "Last name does not match" }] };
  const h = await runWorld.executionFixture(false, { match: "unique", selectedRow: true, personMatch });
  const root = h.start(), before = h.library.read(h.id), signal = new AbortController().signal;
  const { run: review } = await h.rawExecution.execute(root, signal);
  assert.ok(review?.lifecycle.state === "parked-gate" && review.lifecycle.gateId === ONBOARDING_WRITE_REVIEW_GATE);
  const decision = { decision: "existing-person", emplId: chosen.emplId, confirmedBy: "operator" } as const;
  assert.equal(h.approve(root, decision).state, "applied");
  const { run } = await h.rawExecution.execute(root, signal);
  assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed");
  const { failures, gateResults, writeIntents } = h.database.authority;
  assert.deepEqual(failures.listByRun(root.envelope.runId).map(failure => failure.code), ["UCPATH_CONCURRENT_HIRE_UNVERIFIED"]);
  assert.deepEqual(gateResults.listByRun(root.envelope.runId).find(gate => gate.gateId === ONBOARDING_WRITE_REVIEW_GATE)?.result.value, decision);
  assert.deepEqual(writeIntents.listByRun(root.envelope.runId), []);
  assert.deepEqual(writeIntents.countDryRunEvidenceByRun(root.envelope.runId), { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 });
  assert.equal(h.i9.events.some(event => event.startsWith("commit:")), false);
  assert.equal(h.hire.events.some(event => event.startsWith("prepare:hire:") || event === "commit:hire"), false);
  assert.deepEqual(h.hire.rows, []);
  assert.deepEqual(h.repository.runOperations(root.envelope.runId), []);
  assert.deepEqual(h.library.read(h.id), before);
});

it("refuses a saved concurrent candidate with a blank Tracker field before any write", async () => {
  const person = { emplId: EidSchema.parse("10800000"), name: "Hire, Fixture" };
  const { kind: _kind, source: _source, ...saved } = UCPATH_HIRE_PROOF_EXAMPLE;
  const row = { ...saved, emplId: person.emplId, displayedName: person.name, profileId: null };
  const h = await runWorld.executionFixture(false, { match: "unique", selectedRow: true, mode: "rehire",
    personMatch: { hits: [person], confirmed: [person], dropped: [] }, hire: { rows: [row] } });
  const root = h.start();
  const review = await h.rawExecution.execute(root, new AbortController().signal); assert.equal(review.run?.lifecycle.state, "parked-gate", JSON.stringify(h.database.authority.failures.listByRun(root.envelope.runId)));
  assert.equal(h.approve(root, { decision: "existing-person", emplId: person.emplId, confirmedBy: "person-org" }).state, "applied");
  const outcome = await h.rawExecution.execute(root, new AbortController().signal);
  assert.ok(outcome.run?.lifecycle.state === "terminal" && outcome.run.lifecycle.outcome === "failed");
  const failure = h.database.authority.failures.listByRun(root.envelope.runId)[0];
  assert.ok(failure);
  assert.equal(failure.nodeId, "write-plan");
  assert.equal(failure.code, "ONBOARDING_WRITE_REVIEW_REFUSED");
  assert.deepEqual(h.i9.events, []);
  assert.ok(h.hire.events.every(event => event === "probe:hire"));
  assert.deepEqual(h.hire.rows, [row]);
  assert.deepEqual(h.database.authority.runs.listChildren(root.envelope.runId), []);
  assert.deepEqual(h.database.authority.writeIntents.listByRun(root.envelope.runId), []);
  assert.deepEqual(h.repository.runOperations(root.envelope.runId), []);
  assert.deepEqual(h.library.read(h.id)?.workbook.sheets[0].rows[1].cells.slice(3).map(cell => cell.value), [null, null]);
});

it("refuses a changed fresh EID before patching the roster and keeps the original hire settlement", async () => {
  const retainedEid = EidSchema.parse("10800000"), freshEid = EidSchema.parse("10800001");
  const h = await runWorld.executionFixture(false, { match: "unique", selectedRow: true, mode: "new-hire", newHireReceiptEid: retainedEid });
  const root = h.start(), before = h.library.read(h.id);
  const read = h.hire.scanHireTransactions.bind(h.hire);
  let savedReads = 0;
  h.hire.scanHireTransactions = async input => {
    const scan = await read(input);
    if (scan.rows.length === 0 || ++savedReads !== 2) return scan;
    return { ...scan, rows: scan.rows.map(row => ({ ...row, emplId: freshEid })) };
  };
  const outcome = await h.execution.execute(root, new AbortController().signal);
  assert.ok(outcome.run?.lifecycle.state === "terminal" && outcome.run.lifecycle.outcome === "failed");
  assert.equal(h.database.authority.failures.listByRun(root.envelope.runId)[0]?.nodeId, "master-results");
  const intents = h.database.authority.writeIntents.listByRun(root.envelope.runId);
  const retained = intents.find(intent => intent.taskId === "ucpath/create-hire");
  assert.ok(retained?.status === "committed");
  assert.partialDeepStrictEqual(retained.completionProof.value, { emplId: retainedEid });
  assert.equal(h.hire.events.filter(event => event === "commit:hire").length, 1);
  assert.deepEqual(h.repository.runOperations(root.envelope.runId), []);
  assert.deepEqual(h.library.read(h.id), before);
});
