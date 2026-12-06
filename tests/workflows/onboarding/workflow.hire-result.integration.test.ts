import assert from "node:assert/strict";
import { it } from "vitest";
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
  const filed = UcpathHireProofSchema.parse({ ...UCPATH_HIRE_PROOF_EXAMPLE, action: "REH", profileId: null, emplId });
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
});
