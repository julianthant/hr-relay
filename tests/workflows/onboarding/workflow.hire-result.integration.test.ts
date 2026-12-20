import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { createOnboardingWriteWorld } from "../../support/helpers/backend/onboarding-write-world.js";
import { UcpathCreateHire } from "../../../src/models/systems/ucpath/create-hire.js";
import { WorkbookBatchResultSchema } from "../../../src/models/processing/workbooks/read-result.js";
import { I9CreateRemoteRecord } from "../../../src/models/systems/i9/create-remote-record.js";
import { UCPATH_HIRE_PROOF_EXAMPLE, UcpathHireProofSchema } from "../../../src/models/ui/ucpath-hire.js";
import { ONBOARDING_INPUT_EXAMPLE } from "../../../src/models/workflows/onboarding/input.js";
import { OnboardingReadHirePlan } from "../../../src/models/workflows/onboarding/read-hire-plan.js";
import { OnboardingReadWritePlan } from "../../../src/models/workflows/onboarding/read-write-plan.js";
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
});

it("uses the same terminal schema and independently read existing-person receipt in the public workflow and retained proof", () => {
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
  const expected = {
    state: "filed", plan, subject, i9: { state: "not-required" },
    hireWrite: { state: "verified", disposition: "already-present", receipt }, rosterAccess,
  };
  assert.deepEqual(terminal.parseResult(terminal.derive(scope)), expected);
  assert.deepEqual(harness.parseResult(harness.derive(scope)), expected);
  for (const change of [{ action: "REH" }, { transactionId: "T009000002" }, { profileId: "900003" }, { emplId: null }]) {
    const altered = { ...scope, outputs: { ...scope.outputs, "concurrent-hire-receipt": { ...receipt, ...change } } };
    assert.throws(() => terminal.derive(altered), /hire-result-receipt-mismatch/u);
  }
});

const { harness: hireHarness, cleanup } = createOnboardingWriteWorld();
afterEach(cleanup);
const hire = UcpathCreateHire.input.parse({ ...writePlan.hire, comments: writePlan.comments, profileId: UCPATH_HIRE_PROOF_EXAMPLE.profileId });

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
