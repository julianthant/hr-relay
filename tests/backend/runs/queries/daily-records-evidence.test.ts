import { expect, it, vi } from "vitest";
import { FingerprintSchema, PositiveIntSchema, RunIdSchema } from "../../../../src/rules/identity/ids.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { dailyRecordRows } from "../../../../src/backend/runs/queries/daily-records-evidence.js";
import { dailyRecordsExportRows } from "../../../../src/backend/runs/exports/daily-records-table.js";
import { dailyRecordsCheckpointFixture, dailyRecordsEvidenceFixture } from "../../../support/fixtures/daily-records-evidence.js";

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
  expect(rows.every(row => row.runId === run.envelope.runId && row.person?.label === null)).toBe(true);
  expect(new Set(rows.map(row => row.id)).size).toBe(4);
  const exported = dailyRecordsExportRows(rows);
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

it("keeps a preview and a successful run without write evidence out of verified submissions", () => {
  const { run, evidence } = dailyRecordsEvidenceFixture(true);
  expect(dailyRecordRows(run, evidence).map(row => row.outcome)).toEqual(["unknown", "observed-existing", "unknown", "unknown", "preview"]);
  const live = dailyRecordsEvidenceFixture(false);
  expect(dailyRecordRows(live.run, { ...live.evidence, receipt: undefined })).toMatchObject([{ outcome: "unknown", person: null }]);
});

it("refuses mismatched OnBase evidence without exposing raw identifiers or digests", () => {
  const { run, evidence } = dailyRecordsEvidenceFixture(false);
  expect(() => dailyRecordRows(run, { ...evidence, receipt: { ...evidence.receipt, attempt: PositiveIntSchema.parse(2) } }))
    .toThrow(/^TRUST_EVIDENCE_IDENTITY_MISMATCH$/u);
  expect(() => dailyRecordRows(run, { ...evidence, receipt: { ...evidence.receipt, descriptorFingerprint: FingerprintSchema.parse("8".repeat(64)) } }))
    .toThrow(/^daily-records-receipt-fingerprint-mismatch$/u);
});

it("recovers each attempt from its own bound checkpoint and links a retry without borrowing identity", () => {
  const { prior, retry, checkpoint, evidence } = dailyRecordsCheckpointFixture();
  const listByRunAttempt = vi.fn(() => [checkpoint]);
  const checkpoints = { listByRunAttempt };
  expect(dailyRecordRows(prior, { ...evidence, checkpoints })).toMatchObject([{ day: "2026-08-03", person: { label: "Sampleworker, Casefixture" } }]);
  expect(dailyRecordRows(retry, { ...evidence, day: "2026-08-04", checkpoints })).toMatchObject([
    { day: "2026-08-04", attempt: 2, retryOfRunId: prior.envelope.runId, outcome: "pending", person: null },
  ]);
  expect(listByRunAttempt.mock.calls).toEqual([
    ["separations", prior.envelope.itemId, prior.envelope.runId, 1],
    ["separations", prior.envelope.itemId, retry.envelope.runId, 2],
  ]);
  for (const wrong of [{ runId: RunIdSchema.parse("00000000-0000-4000-8000-000000000009") },
    { attempt: retry.envelope.attempt }, { claimGeneration: PositiveIntSchema.parse(2) },
    { descriptorVersion: PositiveIntSchema.parse(prior.envelope.descriptorVersion + 1) },
    { contractFingerprint: FingerprintSchema.parse("9".repeat(64)) },
    { output: { ...checkpoint.output, schemaHash: FingerprintSchema.parse("7".repeat(64)) } }]) {
    expect(dailyRecordRows(prior, { ...evidence, checkpoints: { listByRunAttempt: () => [{ ...checkpoint, ...wrong }] } }))
      .toMatchObject([{ person: null }]);
  }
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
