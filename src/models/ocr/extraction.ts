import { z } from "zod";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import {
  FingerprintSchema,
  IsoInstantSchema,
} from "../../rules/identity/ids.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import {
  OcrFieldPathSchema,
  OcrFormTypeSchema,
  OcrPageKindSchema,
  ocrForm,
} from "./form-registry.js";

import { admitRecord, recordProblems } from "./record-admission.js";
export { answersFingerprint } from "./record-admission.js";

export const ExtractionSourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("provider"),
    providerId: z.string().min(1),
    modelId: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal("local-agent"),
    agentId: z.string().min(1),
    invocation: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal("operator"),
    actorId: z.string().min(1),
  }),
]);
export type ExtractionSource = z.infer<typeof ExtractionSourceSchema>;

export const AbsenceReasonSchema = z.enum(["not-on-form", "blank", "illegible"]);
export type AbsenceReason = z.infer<typeof AbsenceReasonSchema>;

export const SubmittedAnswerSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("read"),
    raw: z.string().min(1),
    confidence: z.number().min(0).max(1),
  }),
  z.strictObject({
    state: z.literal("absent"),
    reason: AbsenceReasonSchema,
  }),
]);
export type SubmittedAnswer = z.infer<typeof SubmittedAnswerSchema>;

export const SubmittedRecordSchema = z.strictObject({
  answers: z.record(OcrFieldPathSchema, SubmittedAnswerSchema),
});
export type SubmittedRecord = z.infer<typeof SubmittedRecordSchema>;

export const SubmittedExtractionSchema = z.strictObject({
  formType: OcrFormTypeSchema,
  source: ExtractionSourceSchema,
  readAt: IsoInstantSchema,
  sourceSha256: FingerprintSchema,
  sourcePage: z.number().int().positive(),
  pageKind: OcrPageKindSchema,
  record: SubmittedRecordSchema.nullable(),
});
export type SubmittedExtraction = z.infer<typeof SubmittedExtractionSchema>;

export const AdmittedAnswerSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("read"),
    path: OcrFieldPathSchema,
    raw: z.string().min(1),
    value: z.union([z.string(), z.boolean()]),
    confidence: z.number().min(0).max(1),
  }),
  z.strictObject({
    state: z.literal("absent"),
    path: OcrFieldPathSchema,
    reason: AbsenceReasonSchema,
  }),
  z.strictObject({
    state: z.literal("unreadable"),
    path: OcrFieldPathSchema,
    raw: z.string().min(1),
    reason: z.string().min(1),
    confidence: z.number().min(0).max(1),
  }),
]);
export type AdmittedAnswer = z.infer<typeof AdmittedAnswerSchema>;

export const AdmittedRecordSchema = z.strictObject({
  answers: z.array(AdmittedAnswerSchema).min(1),
  blockingPaths: z.array(OcrFieldPathSchema),
  answersFingerprint: FingerprintSchema,
});
export type AdmittedRecord = z.infer<typeof AdmittedRecordSchema>;

export const AdmittedExtractionSchema = z.strictObject({
  formType: OcrFormTypeSchema,
  source: ExtractionSourceSchema,
  readAt: IsoInstantSchema,
  sourceSha256: FingerprintSchema,
  sourcePage: z.number().int().positive(),
  pageKind: OcrPageKindSchema,
  record: AdmittedRecordSchema.nullable(),
  pageFingerprint: FingerprintSchema,
}).superRefine((extraction, context) => {
  const issue = (message: string): void => { context.addIssue({ code: "custom", message }); };
  const dataBearing = ocrForm(extraction.formType).pageKinds.includes(extraction.pageKind);
  if (dataBearing && extraction.record === null) {
    issue(`a page classified as ${extraction.pageKind} must carry its record`);
  }
  if (!dataBearing && extraction.record !== null) {
    issue(`a page classified as ${extraction.pageKind} cannot carry a ${extraction.formType} record`);
  }
});
export type AdmittedExtraction = z.infer<typeof AdmittedExtractionSchema>;

export const OcrAdmissionSchema = z.discriminatedUnion("admitted", [
  z.strictObject({ admitted: z.literal(true), extraction: AdmittedExtractionSchema }),
  z.strictObject({ admitted: z.literal(false), problems: z.array(z.string().min(1)).min(1) }),
]);
export type OcrAdmission = z.infer<typeof OcrAdmissionSchema>;

export function admitOcrExtraction(candidate: unknown): OcrAdmission {
  const parsed = SubmittedExtractionSchema.safeParse(candidate);
  if (!parsed.success) {
    return {
      admitted: false,
      problems: parsed.error.issues.map((issue) =>
        `${issue.path.join(".") || "<root>"}: ${issue.message}`),
    };
  }
  const submission = parsed.data;
  const form = ocrForm(submission.formType);
  const problems: string[] = [];

  if (!form.pageKinds.includes(submission.pageKind)) {
    if (submission.record !== null) {
      problems.push(
        `pageKind ${submission.pageKind} does not match this ${submission.formType} run, `
        + "so the page cannot also carry a record",
      );
      return { admitted: false, problems };
    }
    return { admitted: true, extraction: buildAdmitted(submission, null) };
  }

  if (submission.record === null) {
    problems.push(`a page classified as ${submission.pageKind} must carry its record`);
    return { admitted: false, problems };
  }

  const recordIssues = recordProblems(submission, form.fields, submission.record);
  if (recordIssues.length > 0) return { admitted: false, problems: recordIssues };
  const record = admitRecord(submission, form.fields, submission.record, { answer: AdmittedAnswerSchema, record: AdmittedRecordSchema });
  return { admitted: true, extraction: buildAdmitted(submission, record) };
}

function buildAdmitted(
  submission: SubmittedExtraction,
  record: z.infer<typeof AdmittedRecordSchema> | null,
): AdmittedExtraction {
  return AdmittedExtractionSchema.parse({
    formType: submission.formType,
    source: submission.source,
    readAt: submission.readAt,
    sourceSha256: submission.sourceSha256,
    sourcePage: submission.sourcePage,
    pageKind: submission.pageKind,
    record,
    pageFingerprint: FingerprintSchema.parse(sha256Hex(
      `hrauto:ocr-page:v1\0${canonicalJsonStringify({
        pageKind: submission.pageKind,
        answers: record === null ? null : record.answersFingerprint,
      })}`,
    )),
  });
}

export function extractionsAgree(left: AdmittedExtraction, right: AdmittedExtraction): boolean {
  return left.formType === right.formType
    && left.sourceSha256 === right.sourceSha256
    && left.sourcePage === right.sourcePage
    && left.pageFingerprint === right.pageFingerprint;
}
