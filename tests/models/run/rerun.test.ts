import assert from "node:assert/strict";
import { describe,it } from "vitest";
import { projectRerunPlanForOperator, repeatEvidenceDigest, repeatOccurrenceKey, RerunPlanSchema, RerunSourceSchema, SourceBoundRunSchema } from "../../../src/models/run/rerun.js";
import { FingerprintSchema } from "../../../src/rules/identity/ids.js";

const bindings = [{ kind: "test-data-local", inputPath: "documentNumber",
  name: "separationsKualiFinalizationCanaryDocumentNumber", sourceId: "10000000-0000-4000-8000-000000000001" }] as const;

describe("protected rerun evidence", () => {
  it("binds safe completion facts and retained source identity instead of protected proof values", () => {
    const proof = (documentNumber: string, transactionId = "T123456") => ({ status: "committed",
      completionProof: { schemaHash: FingerprintSchema.parse("a".repeat(64)), value: { documentNumber, transactionId } } });
    assert.equal(repeatEvidenceDigest(proof("12345678"), bindings), repeatEvidenceDigest(proof("87654321"), bindings));
    assert.notEqual(repeatEvidenceDigest(proof("12345678"), bindings), repeatEvidenceDigest(proof("12345678", "T234567"), bindings));
    assert.notEqual(repeatEvidenceDigest(proof("12345678"), []), repeatEvidenceDigest(proof("87654321"), []));
    assert.notEqual(repeatEvidenceDigest(proof("12345678"), bindings), repeatEvidenceDigest(proof("12345678"),
      [{ ...bindings[0], sourceId: "10000000-0000-4000-8000-000000000002" }]));
  });
});

describe("rerun plan boundaries", () => {
  const digest = "a".repeat(64);
  const command = "20000000-0000-4000-8000-000000000001";
  const source = { runId: "20000000-0000-4000-8000-000000000002", expectedVersion: 2, intent: "rerun", selectedStepKeys: ["submit"] };
  const plan = { source, warningDigest: digest, warnings: [{ nodeId: "submit-write", taskId: "ucpath/delete-pending-terminations", system: "ucpath",
    businessKeyDigest: digest, writeIntentId: "20000000-0000-4000-8000-000000000003", evidenceDigest: digest }] };

  it("accepts a source without coordinates and refuses one that carries a continuation", () => {
    assert.equal(RerunSourceSchema.parse(source).copiedFrom, undefined);
    assert.equal(RerunSourceSchema.safeParse({ ...source, continuation: {} }).success, false);
  });

  it("withholds a protected transaction key from the operator's plan", () => {
    const shown = projectRerunPlanForOperator(RerunPlanSchema.parse({ ...plan, protectedBindings: bindings }));
    assert.deepEqual(shown.warnings.map(({ businessKeyDigest }) => businessKeyDigest), ["withheld-protected-input"]);
  });

  it("keeps the confirming command out of a plan and requires it on a bound run", () => {
    assert.equal(RerunPlanSchema.safeParse(plan).success, true);
    assert.equal(RerunPlanSchema.safeParse({ ...plan, confirmationCommandId: command }).success, false);
    assert.equal(SourceBoundRunSchema.safeParse(plan).success, false);
    assert.equal(SourceBoundRunSchema.safeParse({ ...plan, confirmationCommandId: command }).success, true);
  });

  it("gives one command and node a single repeat key", () => {
    assert.equal(repeatOccurrenceKey(digest, command, "submit-write"), repeatOccurrenceKey(digest, command, "submit-write"));
    assert.notEqual(repeatOccurrenceKey(digest, command, "submit-write"), repeatOccurrenceKey(digest, command, "other-write"));
  });
});
