import { UcpathReadPayPathPosition } from "../../../../src/models/systems/ucpath/read-paypath-position.js";
import { TransactionResultSchema } from "../../../../src/workflows/work-study/steps/transaction/step.js";
import { ReadMatchOutcome } from "../../../../src/models/workflows/i9-check/read-match-outcome.js";
import { ReadRetentionRow } from "../../../../src/models/workflows/i9-check/read-retention-row.js";
import type { ReadRecordsCheckpoint } from "../../../../src/workflow-kit/records-declaration.js";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { FingerprintSchema, ItemIdSchema, PositiveIntSchema, RunIdSchema, WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { RunEvidenceReceiptSchema } from "../../../../src/models/trust/evidence.js";
import { evidenceLeaves, redactEvidenceLeaf } from "../../../../src/models/trust/evidence-classification.js";
import { RunCheckpointRecordSchema } from "../../../../src/models/workflow/checkpoint.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { ONBASE_EXAMPLE_INPUT } from "../../../../src/models/systems/onbase/import-document.js";
import { workStudyProofExample } from "../../../../src/models/systems/ucpath/match-paypath-work-study.js";
import { UcpathSubmitPayPathWorkStudy } from "../../../../src/models/systems/ucpath/submit-paypath-work-study.js";
import { WorkStudyReadTransactionPlan } from "../../../../src/models/workflows/work-study/read-transaction-plan.js";
import { EMERGENCY_CONTACT_MEMBER_EXAMPLE, EmergencyContactMemberInputSchema } from "../../../../src/models/workflows/emergency-contact-member/input.js";
import { createWorkflowRecords, WORKFLOW_RECORDS } from "../../../../src/backend/app/registries/workflow-descriptors.js";
import { OnbaseCommitImport } from "../../../../src/models/systems/onbase/upload-import.js";
import { dailyRecordRows } from "../../../../src/backend/runs/queries/daily-records-evidence.js";
import { readRetainedEmergencyContactMember } from "../../../../src/workflows/emergency-contact-member/index.js";
import { deriveRunResultDigest, deriveTerminalDependencyDigest, RunResultRecordSchema } from "../../../../src/models/run/result.js";
import { dailyRecordsExportRows } from "../../../../src/backend/runs/exports/daily-records-table.js";
import { dailyRecordsCheckpointFixture, dailyRecordsEvidenceFixture } from "../../../support/fixtures/daily-records-evidence.js";
import { cleanReceiptOf, runRecordOf, uuidOf } from "../../../support/helpers/backend/dashboard-harness.js";

it.each([false, true])("projects classified OnBase evidence without document identifiers (transformed: %s)", transformed => {
  const { run, evidence } = dailyRecordsEvidenceFixture(false, transformed);
  const rows = dailyRecordRows(run, evidence);
  expect(evidence.receipt.actions[0]?.proved?.values).toEqual(expect.arrayContaining([
    expect.objectContaining({ key: "documentId", classification: "direct-identifier", transform: transformed ? "digest" : "allow" }),
    expect.objectContaining({ key: "pageSha256", classification: "direct-identifier", transform: transformed ? "drop" : "allow" }),
  ]));
  expect(rows.map(row => [row.outcome, row.document, row.action?.completion])).toEqual([
    ["verified-submission", "Emergency Contact · page 1", "upload-verify"],
    ["observed-existing", "Emergency Contact · page 1", "upload-verify"],
    ["unknown", "Emergency Contact · page 1", undefined],
    ["verified-recovery", "Emergency Contact · page 1", "upload-verify"],
  ]);
  expect(rows.every(row => row.runId === run.envelope.runId && row.person === null && row.unavailableReason === "identity-not-verified")).toBe(true);
  expect(new Set(rows.map(row => row.id)).size).toBe(4);
  const exported = dailyRecordsExportRows(rows, () => "Example workflow");
  expect(exported.map(row => row.document)).toEqual(rows.map(row => row.document));
  const proof = evidence.receipt.actions[0];
  const forbidden = ["900001", "10800000", "11111111-2222-4333-8444-555555555555", "1".repeat(64), "2".repeat(64),
    evidence.receipt.receiptId, proof?.id, proof?.proofRef, proof?.proved?.idempotencyKeyDigest,
    ...proof?.proved?.values.flatMap(field => field.transform === "digest" ? [field.value] : []) ?? []];
  for (const value of forbidden) {
    expect(value).toBeTypeOf("string");
    expect(JSON.stringify(rows)).not.toContain(value);
    expect(JSON.stringify(exported)).not.toContain(value);
  }
});

it("withholds unverified OnBase input identity on failed, pending and unknown rows while withholding protected subjects", () => {
  const { run, evidence } = dailyRecordsEvidenceFixture(true);
  expect(dailyRecordRows(run, evidence).map(row => row.outcome)).toEqual(["unknown", "observed-existing", "unknown", "unknown", "preview"]);
  const namedInput = { ...ONBASE_EXAMPLE_INPUT, referenceName: "Example, Fern" };
  const live = dailyRecordsEvidenceFixture(false);
  const withName = (lifecycle: Parameters<typeof runRecordOf>[0]["lifecycle"]) => {
    const base = runRecordOf({ seed: 81, workflow: "onbase", dryRun: false, enqueuedAt: "2026-08-03T15:00:00Z", lifecycle });
    return RunRecordSchema.parse({ ...base, input: { ...base.input, raw: namedInput, parsed: { ...base.input.parsed, value: namedInput } } });
  };
  const expectedPerson = null;
  expect(dailyRecordRows(withName({ state: "terminal", outcome: "done", endedAt: "2026-08-03T16:00:00Z" }),
    { ...live.evidence, receipt: undefined })).toMatchObject([{ outcome: "unknown", person: expectedPerson, unavailableReason: "identity-not-verified" }]);
  expect(dailyRecordRows(withName({ state: "terminal", outcome: "failed", endedAt: "2026-08-03T16:00:00Z", failureId: uuidOf(8298) }),
    { ...live.evidence, receipt: undefined })).toMatchObject([{ outcome: "failed", person: expectedPerson, unavailableReason: "identity-not-verified" }]);
  const queuedNamed = withName({ state: "queued" });
  expect(dailyRecordRows(queuedNamed, { ...live.evidence, receipt: undefined }))
    .toMatchObject([{ outcome: "pending", person: expectedPerson, unavailableReason: "identity-not-verified" }]);
  const restrictedInput = { ...namedInput, emplId: namedInput.ucpathId };
  const restricted = RunRecordSchema.parse({ ...queuedNamed, input: { ...queuedNamed.input, raw: restrictedInput, parsed: {
    ...queuedNamed.input.parsed, value: restrictedInput,
    protectedBindings: [{ kind: "test-data-local", inputPath: "emplId", name: "workStudyCanaryEid", sourceId: uuidOf(8299) }],
  } } });
  expect(dailyRecordRows(restricted, { ...live.evidence, receipt: undefined })).toMatchObject([
    { outcome: "pending", identityRestricted: true, person: null, job: null, document: null },
  ]);
});

it("gives verified-recovery to every write whose proof source is recovery-probe", () => {
  const endedAt = "2026-08-03T16:00:00Z";
  const run = runRecordOf({ seed: 86, workflow: "work-study", dryRun: false, enqueuedAt: "2026-08-03T15:00:00Z",
    lifecycle: { state: "terminal", outcome: "done", endedAt } });
  const { workflow, traceId, contractFingerprint, configFingerprint } = run.envelope;
  const taskId = UcpathSubmitPayPathWorkStudy.id;
  const values = evidenceLeaves(workStudyProofExample).map(leaf => redactEvidenceLeaf({ kind: "write-proof", taskId }, leaf));
  const receipt = RunEvidenceReceiptSchema.parse({ ...cleanReceiptOf({ seed: 86, workflow }),
    traceId, descriptorFingerprint: contractFingerprint, configFingerprint, actions: [{
      id: uuidOf(8601), taskId, kind: "commit", writeState: "verified", proofRef: uuidOf(8602),
      occurredAt: endedAt, proved: { system: "ucpath", idempotencyKeyDigest: "b".repeat(64), completion: "save-verify",
        proofSource: "recovery-probe", recordedAt: endedAt, values },
    }] });
  expect(dailyRecordRows(run, { records: WORKFLOW_RECORDS, workflow, day: "2026-08-03", keyOf: () => FingerprintSchema.parse("f".repeat(64)),
    receipt, result: undefined, failure: undefined, checkpoints: { listByRunAttempt: () => [] } }))
    .toMatchObject([{ outcome: "verified-recovery", action: { system: "ucpath", completion: "save-verify", at: endedAt } }]);
});

it("shows a write settled by the operator's Saved answer as unknown in Records and its export", () => {
  const { run, evidence } = dailyRecordsEvidenceFixture(false);
  const [saved] = evidence.receipt.actions;
  if (saved?.proved === undefined) throw new Error("missing saved OnBase action");
  const receipt = RunEvidenceReceiptSchema.parse({ ...evidence.receipt, result: "operator-confirmed", confidence: "partial",
    actions: [{ ...saved, writeState: "operator-confirmed", proved: { ...saved.proved, proofSource: "operator-attestation" } }] });
  const rows = dailyRecordRows(run, { ...evidence, receipt });
  expect(rows).toMatchObject([{ outcome: "unknown", action: { system: "onbase", completion: "upload-verify", at: saved.proved.recordedAt } }]);
  expect(dailyRecordsExportRows(rows, () => "Example workflow")).toMatchObject([{ outcome: "unknown" }]);
});

it("refuses mismatched OnBase evidence without exposing raw identifiers or digests", () => {
  const { run, evidence } = dailyRecordsEvidenceFixture(false);
  expect(() => dailyRecordRows(run, { ...evidence, receipt: { ...evidence.receipt, attempt: PositiveIntSchema.parse(2) } }))
    .toThrow(/^TRUST_EVIDENCE_IDENTITY_MISMATCH$/u);
  expect(() => dailyRecordRows(run, { ...evidence, receipt: { ...evidence.receipt, descriptorFingerprint: FingerprintSchema.parse("8".repeat(64)) } }))
    .toThrow(/^daily-records-receipt-fingerprint-mismatch$/u);
});

it("handles absent, corrupt and older-schema checkpoints distinctly across attempts", () => {
  const { prior, retry, checkpoint, evidence } = dailyRecordsCheckpointFixture();
  const listByRunAttempt = vi.fn((_workflow: string, _itemId: string, runId: string, attempt: number) =>
    runId === prior.envelope.runId && attempt === prior.envelope.attempt ? [checkpoint] : []);
  const checkpoints = { listByRunAttempt };
  expect(dailyRecordRows(prior, { ...evidence, checkpoints })).toMatchObject([{ day: "2026-08-03", person: { label: "Sampleworker, Casefixture" } }]);
  expect(dailyRecordRows(retry, { ...evidence, day: "2026-08-04", checkpoints })).toMatchObject([
    { day: "2026-08-04", attempt: 2, retryOfRunId: prior.envelope.runId, outcome: "pending", person: null },
  ]);
  expect(dailyRecordRows(retry, { ...evidence, day: "2026-08-04", checkpoints })[0]?.unavailableReason).toBeUndefined();
  expect(listByRunAttempt.mock.calls).toEqual([
    ["separations", prior.envelope.itemId, prior.envelope.runId, 1],
    ["separations", prior.envelope.itemId, retry.envelope.runId, 2],
    ["separations", prior.envelope.itemId, retry.envelope.runId, 2],
  ]);
  for (const wrong of [{ runId: RunIdSchema.parse("00000000-0000-4000-8000-000000000009") },
    { itemId: ItemIdSchema.parse("00000000-0000-4000-8000-000000000008") }, { workflowId: WorkflowIdSchema.parse("work-study") },
    { attempt: retry.envelope.attempt },
    { descriptorVersion: PositiveIntSchema.parse(prior.envelope.descriptorVersion + 1) },
    { contractFingerprint: FingerprintSchema.parse("9".repeat(64)) }]) {
    expect(() => dailyRecordRows(prior, { ...evidence, checkpoints: { listByRunAttempt: () => [{ ...checkpoint, ...wrong }] } }))
      .toThrow(/^daily-records-checkpoint-identity-mismatch$/u);
  }
  expect(() => dailyRecordRows(prior, { ...evidence, checkpoints: { listByRunAttempt: () => [{
    ...checkpoint, claimGeneration: PositiveIntSchema.parse(prior.claimGeneration + 1),
  }] } })).toThrow(/^daily-records-checkpoint-claim-generation$/u);
  expect(() => dailyRecordRows(prior, { ...evidence, checkpoints: { listByRunAttempt: () => [{
    ...checkpoint, claimGeneration: PositiveIntSchema.parse(prior.claimGeneration + 1),
    contractFingerprint: FingerprintSchema.parse("9".repeat(64)),
  }] } })).toThrow(/^daily-records-checkpoint-identity-mismatch$/u);
  const olderSchema = { ...checkpoint, output: { ...checkpoint.output, schemaHash: FingerprintSchema.parse("7".repeat(64)) } };
  expect(dailyRecordRows(prior, { ...evidence, checkpoints: { listByRunAttempt: () => [olderSchema] } }))
    .toMatchObject([{ person: null, unavailableReason: "older-evidence-format" }]);
  const descriptor = WORKFLOW_RECORDS.resolve(prior.envelope.workflow);
  if (descriptor === undefined) throw new Error("missing descriptor");
  const contract = { descriptorVersion: PositiveIntSchema.parse(descriptor.version), contractFingerprint: descriptor.contractFingerprint };
  const current = RunRecordSchema.parse({ ...prior, envelope: { ...prior.envelope, ...contract } });
  expect(() => dailyRecordRows(current, { ...evidence, checkpoints: { listByRunAttempt: () => [{ ...olderSchema, ...contract }] } }))
    .toThrow(/^daily-records-checkpoint-schema-mismatch$/u);
  const withOperatorEid = RunRecordSchema.parse({ ...prior, input: { ...prior.input, parsed: { ...prior.input.parsed,
    value: { ...z.record(z.string(), z.unknown()).parse(prior.input.parsed.value), operatorEmployeeId: "10800000" } } } });
  const recovered = dailyRecordRows(withOperatorEid, { ...evidence, checkpoints: { listByRunAttempt: () => [olderSchema] } });
  expect(recovered).toMatchObject([{ person: null, unavailableReason: "older-evidence-format" }]);
  expect(() => dailyRecordRows(prior, { ...evidence, checkpoints: { listByRunAttempt: () => [{
    ...checkpoint, output: { ...checkpoint.output, value: {} },
  }] } })).toThrow(/^daily-records-checkpoint-output-unreadable$/u);
  const typed = RunRecordSchema.parse({ ...withOperatorEid, envelope: { ...withOperatorEid.envelope, stepOmissions: [{
    step: "identity-check", facts: { emplId: "10800000", emplRecord: "0", department: "100 - Example", payrollTitleCode: "0001", payrollTitle: "Example" },
  }] } });
  expect(dailyRecordRows(typed, { ...evidence, checkpoints })).toMatchObject([
    { person: null, job: null, unavailableReason: "identity-not-verified" },
  ]);
});

it("withholds work-study canonical input emplId before the plan exists and honours protected bindings", () => {
  const input = { emplId: "10000001", effectiveDate: "2026-08-03" };
  const seed = runRecordOf({ seed: 87, workflow: "work-study", enqueuedAt: "2026-08-03T15:00:00Z" });
  const run = RunRecordSchema.parse({ ...seed, input: { ...seed.input, raw: input, parsed: { ...seed.input.parsed, value: input } } });
  const keyOf = vi.fn(() => FingerprintSchema.parse("e".repeat(64)));
  const baseEvidence = { records: WORKFLOW_RECORDS, workflow: run.envelope.workflow, day: "2026-08-03", keyOf, receipt: undefined, result: undefined, failure: undefined };
  expect(dailyRecordRows(run, { ...baseEvidence, checkpoints: { listByRunAttempt: () => [] } }))
    .toMatchObject([{ outcome: "pending", person: null, unavailableReason: "identity-not-verified" }]);
  expect(keyOf).not.toHaveBeenCalled();
  const claimed = RunRecordSchema.parse({ ...runRecordOf({ seed: 88, workflow: "work-study", enqueuedAt: "2026-08-03T15:00:00Z",
    lifecycle: { state: "terminal", outcome: "done", endedAt: "2026-08-03T16:00:00Z" } }),
    input: { ...run.input, raw: input, parsed: { ...run.input.parsed, value: input } } });
  const olderPlan = RunCheckpointRecordSchema.parse({
    workflowId: claimed.envelope.workflow, itemId: claimed.envelope.itemId, runId: claimed.envelope.runId, attempt: claimed.envelope.attempt,
    descriptorVersion: claimed.envelope.descriptorVersion, contractFingerprint: claimed.envelope.contractFingerprint,
    nodeId: "transaction-plan", implFingerprint: "c".repeat(64), claimGeneration: claimed.claimGeneration, provenance: [],
    writtenAt: "2026-08-03T15:05:00Z", output: { schemaHash: FingerprintSchema.parse("6".repeat(64)), value: WorkStudyReadTransactionPlan.example },
  });
  const olderRows = dailyRecordRows(claimed, { ...baseEvidence, checkpoints: { listByRunAttempt: () => [olderPlan] } });
  expect(olderRows).toMatchObject([{ person: null, unavailableReason: "older-evidence-format" }]);
  const plan = { ...olderPlan, output: {
    schemaHash: deriveSchemaHash(WorkStudyReadTransactionPlan.output, "output"),
    value: { ...WorkStudyReadTransactionPlan.example, emplId: input.emplId },
  } };
  const checkpoints = { listByRunAttempt: () => [plan] };
  expect(dailyRecordRows(claimed, { ...baseEvidence, checkpoints })).toMatchObject([
    { person: { key: FingerprintSchema.parse("e".repeat(64)), label: plan.output.value.name },
      job: { kind: "position-number", number: plan.output.value.current.positionNumber } },
  ]);
  const typed = RunRecordSchema.parse({ ...claimed, envelope: { ...claimed.envelope, stepOmissions: [{
    step: "ucpath-auth", facts: { emplId: input.emplId, displayedName: plan.output.value.name, positionNumber: plan.output.value.current.positionNumber },
  }] } });
  keyOf.mockClear();
  expect(dailyRecordRows(typed, { ...baseEvidence, checkpoints })).toMatchObject([
    { person: null, job: null, unavailableReason: "identity-not-verified" },
  ]);
  expect(keyOf).not.toHaveBeenCalled();
  const protectedRun = RunRecordSchema.parse({ ...run, input: { ...run.input, parsed: { ...run.input.parsed,
    protectedBindings: [{ kind: "test-data-local", inputPath: "emplId", name: "workStudyCanaryEid", sourceId: uuidOf(8701) }] } } });
  expect(dailyRecordRows(protectedRun, { ...baseEvidence, checkpoints: { listByRunAttempt: () => [] } }))
    .toMatchObject([{ identityRestricted: true, person: null, job: null, document: null }]);
});

it("reads a retained member input that lacks onbaseFiling, document and sourcePage", () => {
  const { document: _document, sourcePage: _sourcePage, onbaseFiling: _onbaseFiling, ...retained } = EMERGENCY_CONTACT_MEMBER_EXAMPLE;
  expect(EmergencyContactMemberInputSchema.safeParse(retained).success).toBe(false);
  expect(readRetainedEmergencyContactMember(retained)).toMatchObject({
    approval: { sourceRunId: retained.approval.sourceRunId }, record: { recordId: retained.record.recordId },
  });
  const seed = runRecordOf({ seed: 89, workflow: "emergency-contact-member", enqueuedAt: "2026-08-03T15:00:00Z" });
  const run = RunRecordSchema.parse({ ...seed, input: { ...seed.input, raw: retained, parsed: { ...seed.input.parsed, value: retained } } });
  expect(dailyRecordRows(run, { records: WORKFLOW_RECORDS, workflow: run.envelope.workflow, day: "2026-08-03", keyOf: () => FingerprintSchema.parse("e".repeat(64)),
    receipt: undefined, result: undefined, failure: undefined, checkpoints: { listByRunAttempt: () => [] } }))
    .toMatchObject([{ person: null, unavailableReason: "identity-not-verified", document: null }]);
  const unreadable = RunRecordSchema.parse({ ...run, input: { ...run.input, raw: {}, parsed: { ...run.input.parsed, value: {} } } });
  expect(dailyRecordRows(unreadable, { records: WORKFLOW_RECORDS, workflow: unreadable.envelope.workflow, day: "2026-08-03",
    keyOf: () => FingerprintSchema.parse("e".repeat(64)), receipt: undefined, result: undefined, failure: undefined,
    checkpoints: { listByRunAttempt: () => [] } })).toMatchObject([{ person: null, unavailableReason: "older-evidence-format" }]);
  const unreadFields = { ...retained, record: { ...retained.record, fields: {} } };
  expect(readRetainedEmergencyContactMember(unreadFields)).toMatchObject({ record: { recordId: retained.record.recordId } });
  const unreadFieldRun = RunRecordSchema.parse({ ...run, input: { ...run.input, raw: unreadFields, parsed: { ...run.input.parsed, value: unreadFields } } });
  expect(dailyRecordRows(unreadFieldRun, { records: WORKFLOW_RECORDS, workflow: unreadFieldRun.envelope.workflow, day: "2026-08-03",
    keyOf: () => FingerprintSchema.parse("e".repeat(64)), receipt: undefined, result: undefined, failure: undefined,
    checkpoints: { listByRunAttempt: () => [] } })).toMatchObject([{ person: null, unavailableReason: "identity-not-verified", document: null }]);
});

it("marks unreadable OnBase and work-study inputs as older evidence", () => {
  const keyOf = () => FingerprintSchema.parse("e".repeat(64));
  const onbase = runRecordOf({ seed: 90, workflow: "onbase", enqueuedAt: "2026-08-03T15:00:00Z" });
  const unreadableOnbase = RunRecordSchema.parse({ ...onbase, input: { ...onbase.input, raw: {}, parsed: { ...onbase.input.parsed, value: {} } } });
  expect(dailyRecordRows(unreadableOnbase, { records: WORKFLOW_RECORDS, workflow: onbase.envelope.workflow, day: "2026-08-03", keyOf, receipt: undefined, result: undefined,
    failure: undefined, checkpoints: { listByRunAttempt: () => [] } }))
    .toMatchObject([{ person: null, unavailableReason: "older-evidence-format" }]);
  const workStudy = runRecordOf({ seed: 91, workflow: "work-study", enqueuedAt: "2026-08-03T15:00:00Z" });
  const unreadableWorkStudy = RunRecordSchema.parse({ ...workStudy, input: { ...workStudy.input, raw: {}, parsed: { ...workStudy.input.parsed, value: {} } } });
  expect(dailyRecordRows(unreadableWorkStudy, { records: WORKFLOW_RECORDS, workflow: workStudy.envelope.workflow, day: "2026-08-03", keyOf, receipt: undefined, result: undefined,
    failure: undefined, checkpoints: { listByRunAttempt: () => [] } }))
    .toMatchObject([{ person: null, unavailableReason: "older-evidence-format" }]);
});

it("marks an unreadable completed person-lookup result as older evidence", () => {
  const run = runRecordOf({ seed: 92, workflow: "person-lookup", enqueuedAt: "2026-08-03T15:00:00Z",
    lifecycle: { state: "terminal", outcome: "done", endedAt: "2026-08-03T16:00:00Z" } });
  const resultValue = { schemaHash: FingerprintSchema.parse("1".repeat(64)), value: {} };
  const result = RunResultRecordSchema.parse({
    runId: run.envelope.runId, attempt: run.envelope.attempt, workflowId: run.envelope.workflow,
    descriptorVersion: run.envelope.descriptorVersion, contractFingerprint: run.envelope.contractFingerprint,
    configFingerprint: run.envelope.configFingerprint, configSnapshotId: run.envelope.configSnapshotId,
    resultSchemaHash: resultValue.schemaHash, result: resultValue, resultDigest: deriveRunResultDigest(resultValue),
    dependencies: [], dependencyDigest: deriveTerminalDependencyDigest([]), createdAt: "2026-08-03T16:00:00Z",
  });
  expect(dailyRecordRows(run, { records: WORKFLOW_RECORDS, workflow: run.envelope.workflow, day: "2026-08-03", keyOf: () => FingerprintSchema.parse("e".repeat(64)),
    receipt: undefined, result, failure: undefined, checkpoints: { listByRunAttempt: () => [] } }))
    .toMatchObject([{ person: null, unavailableReason: "older-evidence-format" }]);
  const descriptor = WORKFLOW_RECORDS.resolve(run.envelope.workflow);
  if (descriptor === undefined) throw new Error("missing descriptor");
  const current = RunRecordSchema.parse({ ...run, envelope: { ...run.envelope, descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint } });
  const currentResult = RunResultRecordSchema.parse({ ...result, descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint });
  expect(() => dailyRecordRows(current, { records: WORKFLOW_RECORDS, workflow: run.envelope.workflow, day: "2026-08-03",
    keyOf: () => FingerprintSchema.parse("e".repeat(64)), receipt: undefined, result: currentResult, failure: undefined,
    checkpoints: { listByRunAttempt: () => [] } })).toThrow(/^daily-records-current-subject-unreadable$/u);
});

it("withholds the person before reading any protected checkpoint", () => {
  const { prior, evidence } = dailyRecordsCheckpointFixture();
  const run = RunRecordSchema.parse({ ...prior, input: { ...prior.input, parsed: { ...prior.input.parsed,
    protectedBindings: [{ kind: "test-data-local", inputPath: "emplId", name: "workStudyCanaryEid",
      sourceId: "00000000-0000-4000-8000-000000000009" }] } } });
  const listByRunAttempt = vi.fn(() => []);
  expect(dailyRecordRows(run, { ...evidence, checkpoints: { listByRunAttempt } })).toMatchObject([
    { identityRestricted: true, person: null, job: null, document: null },
  ]);
  expect(listByRunAttempt).not.toHaveBeenCalled();
});

it("proves an upload only for a workflow that declares it", () => {
  const { run, evidence } = dailyRecordsEvidenceFixture(false);
  const workflow = WorkflowIdSchema.parse("made-up-upload");
  const renamed = RunRecordSchema.parse({ ...run, envelope: { ...run.envelope, workflow } });
  const renamedEvidence = { ...evidence, workflow, receipt: { ...evidence.receipt, workflowId: workflow } };
  const upload = { taskId: OnbaseCommitImport.id, system: "onbase" } as const;
  const outcomes = (records: ReturnType<typeof createWorkflowRecords>) =>
    dailyRecordRows(renamed, { ...renamedEvidence, records }).map(row => row.outcome);
  expect(outcomes(createWorkflowRecords([{ definition: { id: workflow }, records: { upload } }])))
    .toEqual(["verified-submission", "observed-existing", "unknown", "verified-recovery"]);
  expect(outcomes(createWorkflowRecords([]))).toEqual(["unknown", "unknown", "unknown", "unknown"]);
  expect(dailyRecordRows(renamed, renamedEvidence).map(row => [row.outcome, row.person]))
    .toEqual([["unknown", null], ["unknown", null], ["unknown", null], ["unknown", null]]);
});

it.each([true, false])("retains verified PayPath identity when work-study has no plan (finished: %s)", finished => {
  const registration = WORKFLOW_RECORDS.resolve("work-study");
  if (registration === undefined) throw new Error("missing descriptor");
  const seed = runRecordOf({ seed: 95, workflow: "work-study", enqueuedAt: "2026-08-03T15:00:00Z",
    claimGeneration: 1, lifecycle: { state: "terminal", outcome: finished ? "done" : "interrupted", endedAt: "2026-08-03T16:00:00Z" } });
  const input = { emplId: "10000001", effectiveDate: "2026-08-03" };
  const run = RunRecordSchema.parse({ ...seed, envelope: { ...seed.envelope, descriptorVersion: registration.version,
    contractFingerprint: registration.contractFingerprint, ...(finished ? { stepOmissions: [{ step: "transaction", facts: {} }] } : {}) },
    input: { ...seed.input, raw: input, parsed: { ...seed.input.parsed, value: input } } });
  const read = UcpathReadPayPathPosition.example;
  const checkpoint = RunCheckpointRecordSchema.parse({
    workflowId: run.envelope.workflow, itemId: run.envelope.itemId, runId: run.envelope.runId, attempt: run.envelope.attempt,
    descriptorVersion: run.envelope.descriptorVersion, contractFingerprint: run.envelope.contractFingerprint,
    nodeId: "paypath-position", implFingerprint: "c".repeat(64), claimGeneration: run.claimGeneration, provenance: [],
    writtenAt: "2026-08-03T15:05:00Z", output: { schemaHash: deriveSchemaHash(UcpathReadPayPathPosition.output, "output"), value: read },
  });
  const resultValue = { schemaHash: deriveSchemaHash(TransactionResultSchema, "output"), value: { state: "omitted", step: "transaction" } };
  const result = finished ? RunResultRecordSchema.parse({
    runId: run.envelope.runId, attempt: run.envelope.attempt, workflowId: run.envelope.workflow,
    descriptorVersion: run.envelope.descriptorVersion, contractFingerprint: run.envelope.contractFingerprint,
    configFingerprint: run.envelope.configFingerprint, configSnapshotId: run.envelope.configSnapshotId,
    resultSchemaHash: resultValue.schemaHash, result: resultValue, resultDigest: deriveRunResultDigest(resultValue),
    dependencies: [], dependencyDigest: deriveTerminalDependencyDigest([]), createdAt: "2026-08-03T16:00:00Z",
  }) : undefined;
  expect(dailyRecordRows(run, { records: WORKFLOW_RECORDS, workflow: run.envelope.workflow, day: "2026-08-03",
    keyOf: () => FingerprintSchema.parse("e".repeat(64)), receipt: undefined, result, failure: undefined,
    checkpoints: { listByRunAttempt: () => [checkpoint] } })).toMatchObject([
    { person: { label: read.displayedName }, job: { kind: "position-number", number: read.position.positionNumber } },
  ]);
});

it.each([
  { step: "person-lookup", facts: {}, expected: "identity-not-verified" },
  { step: "person-lookup", facts: {}, matched: true, expected: undefined },
  { step: "person-match", facts: { status: "not-found" }, expected: undefined },
  { step: "person-match", facts: { status: "found" }, expected: "identity-not-verified" },
  { step: undefined, facts: {}, expected: undefined },
])("uses the identity supplying step for I-9 Check ($step, $facts, matched: $matched)", ({ step, facts, matched, expected }) => {
  const declaration = WORKFLOW_RECORDS.of("i9-check")?.subject;
  if (declaration === undefined) throw new Error("missing declaration");
  const seed = runRecordOf({ seed: 96, workflow: "i9-check", enqueuedAt: "2026-08-03T15:00:00Z",
    lifecycle: { state: "terminal", outcome: "done", endedAt: "2026-08-03T16:00:00Z" } });
  const run = RunRecordSchema.parse({ ...seed, envelope: { ...seed.envelope,
    ...(step === undefined ? {} : { stepOmissions: [{ step, facts }] }) } });
  const identity = { status: "found", eid: "10000001", name: "Example, Person" } as const;
  const resultValue = { schemaHash: deriveSchemaHash(ReadRetentionRow.output, "output"), value: { ...ReadRetentionRow.example, identity } };
  const result = RunResultRecordSchema.parse({
    runId: run.envelope.runId, attempt: run.envelope.attempt, workflowId: run.envelope.workflow,
    descriptorVersion: run.envelope.descriptorVersion, contractFingerprint: run.envelope.contractFingerprint,
    configFingerprint: run.envelope.configFingerprint, configSnapshotId: run.envelope.configSnapshotId,
    resultSchemaHash: resultValue.schemaHash, result: resultValue, resultDigest: deriveRunResultDigest(resultValue),
    dependencies: [], dependencyDigest: deriveTerminalDependencyDigest([]), createdAt: "2026-08-03T16:00:00Z",
  });
  const checkpoint: ReadRecordsCheckpoint = (_node, schema) => ({ state: "available", value: schema.parse(matched === true ? { identity, shouldLookup: false } : ReadMatchOutcome.example) });
  expect(declaration(run, result, checkpoint, () => false)).toEqual(expected === undefined
    ? { eid: identity.eid, name: identity.name } : { unavailableReason: expected });
  const nobody = { schemaHash: resultValue.schemaHash, value: ReadRetentionRow.example };
  const missing = RunResultRecordSchema.parse({ ...result, result: nobody, resultDigest: deriveRunResultDigest(nobody) });
  expect(declaration(run, missing, checkpoint, () => false)).toEqual({});
});
