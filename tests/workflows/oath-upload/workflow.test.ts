import { randomUUID } from "node:crypto";
import { InquiryProofSchema, InquiryTargetSchema, inquiryExample, inquiryProofExample, sameInquiry } from "../../../src/models/systems/servicenow/inquiry.js";
import { SubmitInquiry } from "../../../src/models/systems/servicenow/submit-inquiry.js";
import { buildApprovedOathSignerInput } from "../../../src/models/workflows/oath-signature/input.js";
import { EidSchema, StableRecordIdSchema } from "../../../src/rules/identity/ids.js";
import { ReadSigners } from "../../../src/models/workflows/oath-upload/read-signers.js";
import { readSignersTask } from "../../../src/workflows/oath-upload/tasks/read-signers.js";
import { OcrApprovedSnapshotSchema, ocrSnapshotDigest } from "../../../src/models/ocr/review.js";
import { oathProofExample } from "../../../src/models/systems/ucpath/oath-contract.js";
import { approvedOathRecord, OATH_APPROVAL } from "../../support/fixtures/oath-signature.js";
import { expect, it } from "vitest";
import { registration } from "../../../src/workflows/oath-upload/index.js";
import { registration as signer } from "../../../src/workflows/oath-signature/index.js";
import { inquiryHold } from "../../../src/backend/runs/start/preflight-scope.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { descriptorRuntimeNodes, workflowDryRunSupport } from "../../../src/workflow-kit/workflow.js";

it("requires a released PDF and all signer outcomes before the protected inquiry", () => {
  const { descriptor } = compileWorkflow(registration.definition);
  expect(workflowDryRunSupport(descriptor).state).toBe("supported");
  const nodes = descriptorRuntimeNodes(descriptor);
  expect(nodes.filter(node => node.kind === "child-run")).toMatchObject([
    { target: { id: "ocr" }, cardinality: "one", await: "terminal", join: "one", policy: { cascadeCancel: "cascade" } },
    { target: { id: "oath-signature" }, cardinality: "many", await: "terminal", join: "all-settled", policy: { cascadeCancel: "cascade" } },
  ]);
  expect(nodes.at(-1)).toMatchObject({ kind: "transaction", commit: { uses: { writeSafety: {
    idempotency: { repeat: "forbidden", recoveryAbsence: { kind: "unprovable" } },
  } } } });
});

const signed = approvedOathRecord();
const unreadableDate = approvedOathRecord({ state: "read", raw: "13/45/26", confidence: 1 });
const unsigned = { ...signed, fields: { ...signed.fields, answers: signed.fields.answers.map(answer =>
  answer.path === "employeeSigned" && answer.state === "read" ? { ...answer, raw: "no", value: false } : answer) } };
const secondSigner = { ...signed, recordId: StableRecordIdSchema.parse(`${"b".repeat(64)}#oath#2`), assertedEid: EidSchema.parse("10000002") };

it("releases signed oaths with their own Employee IDs and a readable or blank date", () => {
  const refusal = compileWorkflow(registration.definition).descriptor.approvedOcrRecordsRefusal;
  const blankDate = approvedOathRecord({ state: "absent", reason: "blank" });
  expect(refusal?.([signed, secondSigner])).toBeUndefined();
  expect(refusal?.([blankDate, secondSigner])).toBeUndefined();
  expect(buildApprovedOathSignerInput(OATH_APPROVAL, blankDate).signatureDate).toBeUndefined();
});

it.each([
  ["an unreadable date", [secondSigner, unreadableDate]],
  ["an illegible date", [secondSigner, approvedOathRecord({ state: "absent", reason: "illegible" })]],
  ["no employee signature", [secondSigner, unsigned]],
  ["no Employee ID", [secondSigner, { ...signed, assertedEid: null }]],
  ["a repeated Employee ID", [signed, { ...secondSigner, assertedEid: signed.assertedEid }]],
  ["no records", []],
])("refuses to release oaths with %s", (_reason, records) => {
  const refusal = compileWorkflow(registration.definition).descriptor.approvedOcrRecordsRefusal;
  expect(unreadableDate.fields.answers).toContainEqual(expect.objectContaining({ path: "signatureDate", state: "unreadable" }));
  expect(refusal?.(records)).toBe("OATH_RELEASE_INCOMPLETE");
});

it("holds live upload and delegated signer runs without an attachment reader", () => {
  const upload = compileWorkflow(registration.definition).descriptor;
  const signature = compileWorkflow(signer.definition).descriptor;
  expect(inquiryHold(upload, false, undefined)).toMatch(/^Oath Upload requires a dry run$/u);
  expect(inquiryHold(signature, false, undefined, true)).toMatch(/^Oath Upload requires a dry run$/u);
  expect(inquiryHold(signature, false, undefined)).toBeUndefined();
  expect(inquiryHold(upload, true, undefined)).toBeUndefined();
  expect(inquiryHold(signature, true, undefined, true)).toBeUndefined();
});

it("uses the reviewed digest for duplicate prevention and rejects an invalid or mismatched receipt", () => {
  const { key } = SubmitInquiry.writeSafety.idempotency;
  expect(key(inquiryExample)).toBe(key({ ...inquiryExample, fileName: "Renamed.pdf" }));
  expect(key(inquiryExample)).not.toBe(key(InquiryTargetSchema.parse({ ...inquiryExample, document: { ...inquiryExample.document, sha256: "f".repeat(64) } })));
  expect(InquiryTargetSchema.safeParse({ ...inquiryExample, fileName: "../Oaths.pdf" }).success).toBe(false);
  expect(InquiryProofSchema.safeParse({ ...inquiryProofExample, ticketNumber: "HRC0000002" }).success).toBe(false);
  expect(InquiryProofSchema.safeParse({ ticketNumber: "HRC0000001" }).success).toBe(false);
  expect(sameInquiry(inquiryExample, inquiryProofExample)).toBe(true);
  expect(SubmitInquiry.writeSafety.matchesRetainedProof?.(inquiryExample, inquiryProofExample)).toBe(true);
  expect(sameInquiry({ ...inquiryExample, fileName: "Another.pdf" }, inquiryProofExample)).toBe(false);
  expect(SubmitInquiry.writeSafety.completion.proofSchema.parse(inquiryProofExample)).toEqual(inquiryProofExample);
  expect(SubmitInquiry.writeSafety.completion.outputFromProof(inquiryProofExample)).toEqual(inquiryProofExample);
  expect(InquiryProofSchema.safeParse({ ...inquiryProofExample, attachment: { ...inquiryProofExample.attachment, ticketNumber: "HRC0000002" } }).success).toBe(false);
  expect(InquiryProofSchema.safeParse({ ...inquiryProofExample, attachment: { ...inquiryProofExample.attachment, mediaType: "text/plain" } }).success).toBe(false);
});

it.each([
  ["SHA256", { sha256: "f".repeat(64) }],
  ["byte count", { bytes: inquiryExample.document.bytes + 1 }],
  ["file name", { fileName: "Another.pdf" }],
])("rejects independently observed attachment identity change %s", (_field, change) => {
  const proof = InquiryProofSchema.parse({ ...inquiryProofExample, attachment: { ...inquiryProofExample.attachment, ...change } });
  expect(sameInquiry(inquiryExample, proof)).toBe(false);
});

it("proves the same PDF without the artifact ID, which only Relay knows", () => {
  const uploadedAgain = InquiryTargetSchema.parse({ ...inquiryExample, document: { ...inquiryExample.document, id: randomUUID() } });
  expect(sameInquiry(uploadedAgain, inquiryProofExample)).toBe(true);
  expect(InquiryProofSchema.safeParse({ ...inquiryProofExample,
    attachment: { ...inquiryProofExample.attachment, id: inquiryExample.document.id } }).success).toBe(false);
});

it("refuses retained proof for the same PDF digest with a different file name", () => {
  const target = { ...inquiryExample, fileName: "Another.pdf" };
  expect(SubmitInquiry.writeSafety.idempotency.key(target)).toBe(SubmitInquiry.writeSafety.idempotency.key(inquiryExample));
  expect(SubmitInquiry.writeSafety.matchesRetainedProof?.(target, inquiryProofExample)).toBe(false);
});

function signerCase() {
  const first = approvedOathRecord();
  const records = [first, { ...first, recordId: `${"b".repeat(64)}#oath#2`, assertedEid: "10000002" }];
  const { digest: reviewDigest, ...reference } = OATH_APPROVAL;
  const snapshot = OcrApprovedSnapshotSchema.parse({ ...reference, reviewDigest, selectedRecordIds: records.map(record => record.recordId),
    records, approvedBy: "local-operator", approvedAt: "2026-11-02T12:00:00.000Z" });
  const approval = { ...reference, digest: ocrSnapshotDigest(snapshot) };
  const members = records.map(({ assertedEid: emplId }, index) => ({
    state: "done", runId: randomUUID(), itemId: randomUUID(),
    output: { disposition: index === 0 ? "committed" : "already-present", emplId, signatureDate: oathProofExample.signatureDate,
      proof: { ...oathProofExample, emplId, profile: { ...oathProofExample.profile, emplId } } },
  }));
  return { snapshot, approval, members, preview: false, target: inquiryExample };
}

async function verify(input: unknown) {
  return readSignersTask.impl.run({ input: ReadSigners.input.parse(input), ctx: { signal: new AbortController().signal,
    log: { debug() {}, info() {}, warn() {} }, recordData() {}, fail(code) { throw new Error(code); } } });
}

it("requires both ordered signer proofs and accepts a matching already-present signer", async () => {
  const valid = signerCase();
  await expect(verify(valid)).resolves.toEqual(inquiryExample);
  await expect(verify({ ...valid, members: valid.members.slice(1) })).rejects.toThrow("OATH_SIGNERS_UNVERIFIED");
  await expect(verify({ ...valid, members: [...valid.members].reverse() })).rejects.toThrow("OATH_SIGNERS_UNVERIFIED");
  await expect(verify({ ...valid, approval: OATH_APPROVAL })).rejects.toThrow("OATH_SIGNERS_UNVERIFIED");
});

it.each(["skipped", "omitted", "preview", "failed", "blocked", "cancelled", "wrong-proof", "missing-proof"] as const)(
  "stops when a required signer is %s", async state => {
    const valid = signerCase();
    const [first, second] = valid.members;
    if (second === undefined) throw new Error("The second approved signer is required");
    const { runId, itemId, output } = second;
    const { emplId, signatureDate } = output;
    const alternatives = {
      skipped: { ...second, output: { disposition: state, emplId, reason: "no-crm-record" } },
      omitted: { ...second, output: { disposition: state, emplId, step: "signature-save" } },
      preview: { ...second, output: { disposition: state, emplId, signatureDate } },
      failed: { state, runId, itemId, failureId: randomUUID() },
      blocked: { state, runId, itemId, failureId: randomUUID(), reason: "Uncertain save" },
      cancelled: { state, runId, itemId, cancelledBy: "operator", reason: "Cancelled during review" },
      "wrong-proof": { ...second, output: { ...output, proof: oathProofExample } },
      "missing-proof": { ...second, output: { ...output, proof: undefined } },
    };
    const input = { ...valid, members: [first, alternatives[state]] };
    if (state === "missing-proof") expect(ReadSigners.input.safeParse(input).success).toBe(false);
    else await expect(verify(input)).rejects.toThrow("OATH_SIGNERS_UNVERIFIED");
    if (state === "preview") await expect(verify({ ...input, preview: true })).resolves.toEqual(inquiryExample);
  });
