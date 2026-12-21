import type { OcrReviewRevision } from "./review.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import type { z } from "zod";
import type { OcrOperatorPagesSchema } from "./review-record.js";
import { admitOcrExtraction, answersFingerprint, type SubmittedAnswerSchema, type AdmittedRecord } from "./extraction.js";
import { fieldOnPageKind, ocrForm } from "./form-registry.js";
import type { OcrResultSchema } from "../workflows/ocr/result.js";
import { CommandIdSchema, StableRecordIdSchema } from "../../rules/identity/ids.js";

type OcrSeed = z.output<typeof OcrResultSchema>;
export function operatorOcrRecordId(seed: z.output<typeof OcrResultSchema>, commandId: string) {
  return StableRecordIdSchema.parse(`${seed.review.accounting.manifest.document.sha256}#operator-added-${seed.review.formType}-${CommandIdSchema.parse(commandId)}#1`);
}

export function operatorOcrFields(seed: z.output<typeof OcrResultSchema>, pages: z.output<typeof OcrOperatorPagesSchema>,
  values: Readonly<Record<string, z.input<typeof SubmittedAnswerSchema>>>, readAt: string): AdmittedRecord {
  const form = ocrForm(seed.review.formType);
  if (pages.length !== form.pageKinds.length || form.pageKinds.some((kind, index) => pages[index]?.pageKind !== kind)
    || pages.some(binding => !seed.review.accounting.manifest.pages.some(page => page.sourcePage === binding.sourcePage))
    || Object.keys(values).length !== form.fields.length || form.fields.some(field => values[field.path] === undefined)) {
    throw new Error("ocr-operator-record-source-invalid");
  }
  const readings = pages.map(binding => {
    const admitted = admitOcrExtraction({ formType: form.formType, ...binding,
      source: { kind: "operator", actorId: "local-operator" }, readAt,
      sourceSha256: seed.review.accounting.manifest.document.sha256,
      record: { answers: Object.fromEntries(form.fields.map(field => [field.path, fieldOnPageKind(field, binding.pageKind)
        ? values[field.path] : { state: "absent", reason: "not-on-form" }])) } });
    if (!admitted.admitted || admitted.extraction.record === null) throw new Error("ocr-operator-record-fields-invalid");
    return { ...binding, record: admitted.extraction.record };
  });
  const answers = form.fields.map(field => {
    const reading = readings.find(reading => fieldOnPageKind(field, reading.pageKind));
    const answer = reading?.record.answers.find(answer => answer.path === field.path);
    if (answer === undefined) throw new Error("ocr-operator-record-field-missing");
    return answer;
  }).sort((left, right) => left.path.localeCompare(right.path));
  return { answers, blockingPaths: [...new Set(readings.flatMap(reading => reading.record.blockingPaths))].sort(),
    answersFingerprint: answersFingerprint(answers) };
}

export function blankOperatorOcrFields(seed: z.output<typeof OcrResultSchema>, pages: z.output<typeof OcrOperatorPagesSchema>, readAt: string) {
  return operatorOcrFields(seed, pages, Object.fromEntries(ocrForm(seed.review.formType).fields.map(field => [field.path,
    field.localKind === "boolean" ? { state: "read", raw: "false", confidence: 1 } : { state: "absent", reason: "blank" }])), readAt);
}
const operatorLayouts = {
  "emergency-contact": {
    optional: ["employee.employeeId", "employee.dateCompleted", "employee.address1", "employee.city", "employee.state", "employee.postalCode",
      "employee.cellPhone", "employee.homePhone", "contact.cellPhone", "contact.homePhone", "contact.workPhone", "contact.address1",
      "contact.city", "contact.state", "contact.postalCode"],
    required: ["contact.name", "contact.relationship", "employee.name"], flags: [],
  },
  oath: { optional: ["employeeId", "signatureDate"], required: ["printedName"], flags: ["employeeSigned", "officerSigned"] },
  i9: { optional: ["middleInitial", "dateOfBirth", "ssn", "hireDate"], required: ["firstName", "lastName"], flags: [] },
} as const;

export function retainedBlankOperatorFields(formType: OcrSeed["review"]["formType"], saved: AdmittedRecord): AdmittedRecord {
  const { optional, required, flags } = operatorLayouts[formType];
  const hasPid = saved.answers.some(answer => answer.path === "employee.pid");
  const paths = [...optional, ...required].map(path => path === "employee.dateCompleted" && hasPid ? "employee.pid" : path);
  const answers = [
    ...paths.map(path => ({ state: "absent" as const, path, reason: "blank" as const })),
    ...flags.map(path => ({ state: "read" as const, path, raw: "false", value: false, confidence: 1 })),
  ].sort((left, right) => left.path.localeCompare(right.path));
  return { answers, answersFingerprint: answersFingerprint(answers), blockingPaths: [...required] };
}

export function validateOcrCorrection(seed: OcrSeed, entry: OcrReviewRevision["records"][number]): void {
  if (entry.contactAddress !== undefined && seed.review.formType !== "emergency-contact") throw new Error("ocr-review-correction-invalid");
  const answers = Object.fromEntries(entry.fields.answers.map(answer => [answer.path, answer.state === "absent"
    ? { state: "absent" as const, reason: answer.reason } : { state: "read" as const, raw: answer.raw, confidence: answer.confidence }]));
  let fields: AdmittedRecord | null;
  if (entry.provenance !== undefined) {
    fields = operatorOcrFields(seed, entry.provenance.pages, answers, entry.provenance.createdAt);
  } else {
    const source = seed.review.records.find(record => record.recordId === entry.recordId);
    const outcome = seed.review.accounting.outcomes.find(page => page.state === "done" && page.output.extractionId === source?.extractionId);
    if (outcome?.state !== "done") throw new Error("ocr-review-record-source-missing");
    const { record: _record, pageFingerprint: _fingerprint, ...metadata } = outcome.output.extraction;
    const admitted = admitOcrExtraction({ ...metadata, record: { answers } });
    if (!admitted.admitted) throw new Error("ocr-review-correction-invalid");
    fields = admitted.extraction.record;
  }
  if (canonicalJsonStringify(fields) !== canonicalJsonStringify(entry.fields)) throw new Error("ocr-review-correction-invalid");
}
