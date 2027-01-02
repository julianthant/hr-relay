import { z } from "zod";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { chooseOcrRoster } from "../../../../rules/spreadsheets/ocr-roster.js";
import { WORKSHEET_ROW_CHOICE_GATE } from "../../../../models/processing/workbooks/reference-choice.js";
import { InquiryProofSchema } from "../../../../models/systems/servicenow/inquiry.js";
import { ReadAttachment } from "../../../../models/systems/servicenow/read-attachment.js";
import { StageInquiry } from "../../../../models/systems/servicenow/stage-inquiry.js";
import { SubmitInquiry } from "../../../../models/systems/servicenow/submit-inquiry.js";
import { OathUploadInputSchema } from "../../../../models/workflows/oath-upload/input.js";
import { ReadSigners } from "../../../../models/workflows/oath-upload/read-signers.js";
import { buildApprovedOathSignerInput, OathSignatureInputSchema } from "../../../../models/workflows/oath-signature/input.js";
import { OathSignatureResultSchema } from "../../../../models/workflows/oath-signature/result.js";
import { VerifiedWriteDispositionSchema } from "../../../../models/write-safety/write-resolution.js";
import type { OcrApprovedSnapshot } from "../../../../models/ocr/review.js";
import { EidSchema, WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { TaskError } from "../../../../workflow-kit/errors.js";
import { defineStep, inheritStepProof, type WorkflowAuthor, type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { buildApprovedOcrRecords } from "../../../../workflow-kit/approved-ocr-records.js";

const review = { key: "read-document", label: "Read and approve PDF", system: "local",
  review: { pages: [{ id: "oath-pdf", title: "Oath PDF", mode: "Read only", nodeIds: [WORKSHEET_ROW_CHOICE_GATE, "read-roster-choice", "read-document", "approved-records"],
    lines: [{ id: "review-pdf", kind: "read", text: "Read the PDF and wait for you to approve its oaths.", nodeIds: ["read-document", "approved-records"] }],
    fields: [{ id: "pdf", label: "PDF", inputField: "fileName", example: "Oaths.pdf", source: { origin: "PDF upload", detail: "The original oath PDF.", chain: [] } }] }],
    branchLabels: [], starts: [{ nodeId: "read-document", each: "This PDF" }] } } as const;
const signers = { key: "members", label: "Save each signer's oath", system: "ucpath",
  review: { pages: [{ id: "signers", title: "Approved signers", mode: "Read only", nodeIds: ["members", "read-signers"],
    lines: [{ id: "check-signers", kind: "check", text: "Stop unless every signer has a matching result.", nodeIds: ["members", "read-signers"] }], fields: [] }],
    branchLabels: [], starts: [{ nodeId: "members", each: "Each approved signer" }],
    outcomes: [{ nodeId: "members", value: "child-failed", then: "Stops before opening ServiceNow." }] } } as const;
const inquiry = { key: "inquiry", label: "File the HR inquiry", system: "servicenow",
  review: { pages: [{ id: "inquiry", title: "HR General Inquiry", mode: "Fill form", nodeIds: ["read-attachment", "submit-inquiry"],
    lines: [{ id: "check-document", kind: "check", text: "Check that the PDF is the reviewed file.", nodeIds: ["read-attachment"] },
      { id: "prepare-inquiry", kind: "action", text: "Fill the inquiry and submit it once.", nodeIds: ["submit-inquiry"] }],
    fields: [] }], branchLabels: [] } } as const;

const result = z.union([z.strictObject({ disposition: VerifiedWriteDispositionSchema, proof: InquiryProofSchema }),
  z.strictObject({ disposition: z.literal("preview") })]);
type Author = WorkflowAuthor<typeof OathUploadInputSchema>;
function refuse(): never {
  throw new TaskError(ReadSigners.id, "OATH_SIGNERS_UNVERIFIED", "The reviewed PDF and every signer must be verified before filing.");
}

type ApprovedRecord = OcrApprovedSnapshot["records"][number];

function dateReady(record: ApprovedRecord): boolean {
  const [date, ...others] = record.fields.answers.filter(answer => answer.path === "signatureDate");
  if (date === undefined || others.length > 0) return false;
  return date.state === "read" || (date.state === "absent" && date.reason !== "illegible");
}

function signerReady(record: ApprovedRecord): boolean {
  const signed = record.fields.answers.filter(answer => answer.path === "employeeSigned");
  return EidSchema.safeParse(record.assertedEid).success && signed.length === 1 && signed[0]?.state === "read" && signed[0].value === true
    && dateReady(record);
}

export function oathUploadApprovalRefusal(records: readonly ApprovedRecord[]) {
  const distinct = new Set(records.map(record => record.assertedEid)).size === records.length;
  return records.length > 0 && distinct && records.every(signerReady) ? undefined : "OATH_RELEASE_INCOMPLETE" as const;
}

function buildSigners(author: Author) {
  const graph = buildApprovedOcrRecords(author, {
    ocrInput: (input, choice) => ({ ...input, formType: "oath", roster: chooseOcrRoster(input, choice), rosterChoice: "not-required" }),
    target: { id: WorkflowIdSchema.parse("oath-signature"), input: OathSignatureInputSchema, result: OathSignatureResultSchema },
    memberSystem: "ucpath", memberLabel: signers.label, filter: () => true,
    validate: records => {
      if (oathUploadApprovalRefusal(records) !== undefined) refuse();
    },
    memberInput: (input, approved, ocr) => {
      if (ocr.review.formType !== "oath" || ocr.review.accounting.readingId !== input.readingId
        || canonicalJsonStringify(ocr.review.accounting.manifest.document) !== canonicalJsonStringify(input.document)) refuse();
      return buildApprovedOathSignerInput(approved.approval, approved.record);
    },
  });
  const checked = author.task({ id: "read-signers", contract: ReadSigners, replay: "always-rerun" },
    [graph.ocr, graph.approved, graph.members], ({ input, outputs, dryRun }) => {
      const child = outputs["read-document"];
      if (child.state !== "done" || child.output.approvedSnapshot === null) refuse();
      return { snapshot: outputs["approved-records"].snapshot, approval: child.output.approvedSnapshot, preview: dryRun !== undefined,
        members: [...outputs.members], target: { document: input.document, fileName: input.fileName } };
    });
  return { checked, steps: [[review, graph.steps[0][1]], [signers, [graph.members, checked]]] as const };
}

function build(author: Author) {
  const upstream = buildSigners(author);
  const attachment = author.task({ id: "read-attachment", contract: ReadAttachment, replay: "always-rerun" }, [upstream.checked],
    ({ outputs, dryRun }) => ({ ...outputs["read-signers"], preview: dryRun !== undefined }));
  const submit = author.transaction({ id: "submit-inquiry", label: inquiry.label, prepare: StageInquiry, commit: SubmitInquiry,
    dryRun: "stop-after-prepare", probePolicy: "retries-and-recovery-only", probeToFenceMaxMs: 45_000 }, [attachment], {
    prepareBind: ({ outputs }) => outputs["read-attachment"], commitBind: ({ outputs }) => outputs["read-attachment"],
  });
  return { steps: [...upstream.steps, [inquiry, [attachment, submit]]] as const,
    result: author.result(result, [submit], ({ outputs, dryRun }): z.input<typeof result> => {
      if (dryRun !== undefined) return { disposition: "preview" };
      const effect = outputs["submit-inquiry"];
      if (effect === undefined) refuse();
      return { disposition: effect.disposition, proof: InquiryProofSchema.parse(effect.output) };
    }) };
}

export const inquiryDefinition = defineStep({ group: inquiry, build,
  proof: { id: "oath-upload-inquiry", order: 91, build: (parent: WorkflowDefinition<typeof OathUploadInputSchema>) => ({
    ...inheritStepProof(parent), code: "oui", label: "Oath inquiry", summary: "Check signer results and prepare one inquiry for the original PDF.", steps: build,
  }) },
});
