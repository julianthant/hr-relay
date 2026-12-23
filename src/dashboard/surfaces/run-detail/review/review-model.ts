import type { ReviewPage } from "../../../../models/dashboard/run-detail.js";
import { CANONICAL_FIELDS } from "../../../../models/fields/registry.js";
import { ocrForm, type OcrFieldSpec, type OcrFormSpec, type OcrFormType } from "../../../../models/ocr/form-registry.js";
import { initialOcrReviewRecords, ocrRecordName, operatorOcrFields } from "../../../../models/ocr/review.js";
import { OcrOperatorPagesSchema, ocrRecordSourcePages, type OcrReviewRecord } from "../../../../models/ocr/review-record.js";
import { admitOcrExtraction, type SubmittedAnswer } from "../../../../models/ocr/extraction.js";
import { EidSchema } from "../../../../rules/identity/ids.js";
import { OcrReviewCommandRequestSchema } from "../../../../rules/commands/commands.js";
import { contactAddressFields, contactAddressPath, correctedContactAddress } from "./review-contact-address.js";
import type { ReviewField, ReviewRecordView, ReviewSourcePage } from "./review-record-model.js";

const IDENTITY_HOLD_LABELS = { "lookup-failed": "Lookup failed", "not-looked-up": "Not looked up", "no-match": "No UCPath match", "multiple-matches": "Several UCPath matches",
  "name-differs": "Name differs from UCPath", "eid-differs": "EID differs from UCPath", "awaiting-assertion": "Not confirmed yet" } as const;

type OcrReview = ReviewPage extends { readonly ocr?: infer Review } ? NonNullable<Review> : never;
type Revision = OcrReview["revision"];
type RevisionRecord = Revision["records"][number];
type SeedRecord = Revision["seed"]["review"]["records"][number];
type Answer = RevisionRecord["fields"]["answers"][number];
type InitialRecord = ReturnType<typeof initialOcrReviewRecords>[number];
type FieldValues = Readonly<Record<string, string>>;
type Drafts = Readonly<Record<string, FieldValues>>;

const sourceField = (pageKind: string) => pageKind === "i9-section1" ? "section1" : pageKind === "i9-section2" ? "section2" : "sourcePage";
const eidPathOf = (form: OcrFormSpec): string => form.fields.find(spec => spec.canonicalFieldId === "eid")?.path ?? "assertedEid";
const answerText = (answer: Answer): string => answer.state === "read" ? String(answer.value) : answer.state === "unreadable" ? answer.raw : answer.reason === "not-on-form" ? "Not on form" : "";

export function supportsContactAddressReview(formType: OcrFormType): boolean {
  return ocrForm(formType).fields.some(field => field.path === "contact.address1" && field.canonicalFieldId === "address1");
}

function operatorPages(record: OcrReviewRecord, values: FieldValues) {
  if (record.provenance === undefined) throw new Error("RUN_REVIEW_SOURCE_UNAVAILABLE");
  return OcrOperatorPagesSchema.parse(record.provenance.pages.map(page => ({ ...page,
    sourcePage: values[sourceField(page.pageKind)] === undefined ? page.sourcePage : Number(values[sourceField(page.pageKind)]) })));
}

function fieldKind(spec: OcrFieldSpec): ReviewField["kind"] {
  if (spec.localKind === "boolean") return "boolean";
  if (spec.canonicalFieldId === "relationship") return "relationship";
  return spec.canonicalFieldId !== null && ["dob", "hireDate", "signatureDate"].includes(spec.canonicalFieldId) ? "date" : undefined;
}

function fieldLabel(spec: OcrFieldSpec): string {
  const canonical = spec.canonicalFieldId === null ? undefined : CANONICAL_FIELDS[spec.canonicalFieldId];
  const localLabel = spec.path.split(".").at(-1)!.replace(/([a-z])([A-Z])/gu, "$1 $2");
  return canonical?.label ?? localLabel[0].toUpperCase() + localLabel.slice(1);
}

function fieldProblem(answer: Answer, blockingPaths: readonly string[]): string | undefined {
  if (blockingPaths.includes(answer.path)) return "Needs review";
  return answer.state === "absent" && answer.reason === "illegible" ? "Illegible" : undefined;
}

function reviewField(spec: OcrFieldSpec, record: RevisionRecord, draft: FieldValues | undefined): ReviewField {
  const answer = record.fields.answers.find(candidate => candidate.path === spec.path);
  if (answer === undefined) throw new Error("RUN_REVIEW_FIELD_UNAVAILABLE");
  const assertedEid = spec.canonicalFieldId === "eid" && record.assertedEid !== null ? record.assertedEid : undefined;
  return { key: spec.path, label: fieldLabel(spec), section: spec.path.startsWith("contact.") ? "Emergency Information" : "Employee", kind: fieldKind(spec), problem: fieldProblem(answer, record.fields.blockingPaths),
    readOnly: answer.state === "absent" && answer.reason === "not-on-form", value: draft?.[spec.path] ?? assertedEid ?? answerText(answer) };
}

function recordFields(form: OcrFormSpec, record: RevisionRecord, bindings: ReturnType<typeof operatorPages> | undefined, draft: FieldValues | undefined): ReviewField[] {
  const fields = form.fields.map(spec => reviewField(spec, record, draft));
  if (!form.fields.some(spec => spec.canonicalFieldId === "eid")) fields.unshift({ key: "assertedEid", label: CANONICAL_FIELDS.eid.label,
    section: "Employee", value: draft?.assertedEid ?? record.assertedEid ?? "" });
  if (bindings !== undefined && form.formType === "i9") for (const binding of bindings) fields.push({ key: sourceField(binding.pageKind),
    label: binding.pageKind === "i9-section1" ? "Section 1 page" : "Section 2 page", section: "I-9", value: String(binding.sourcePage) });
  if (supportsContactAddressReview(form.formType)) fields.push(...contactAddressFields(record, draft));
  return fields;
}

function fieldLabels(fields: readonly ReviewField[]): ReadonlyMap<string, string> {
  return new Map(fields.map(field => [field.key, fields.some(other => other.key !== field.key && other.label === field.label)
    ? `${field.section}: ${field.label}` : field.label]));
}

function recordWarnings(record: RevisionRecord, label: (path: string) => string): string[] {
  const flagged = (answer: Answer) => record.fields.blockingPaths.includes(answer.path) ? [`${label(answer.path)} needs review`]
    : answer.state === "absent" && answer.reason === "illegible" ? [`${label(answer.path)} is illegible`] : [];
  return [...(record.provenance === undefined ? [] : ["Operator-added record"]), ...record.fields.answers.flatMap(flagged)];
}

function recordView(review: OcrReview, record: RevisionRecord, fields: readonly ReviewField[], sourcePages: readonly number[]) {
  const labels = fieldLabels(fields);
  const label = (path: string) => labels.get(path) ?? path;
  const hold = record.assertedEid === null ? review.identityHolds.find(item => item.recordId === record.recordId) : undefined;
  const unconfirmed = record.assertedEid === null ? hold === undefined ? "Not confirmed" : IDENTITY_HOLD_LABELS[hold.reason] : undefined;
  return { id: record.recordId, page: sourcePages[0],
    ...(unconfirmed === undefined ? {} : { unconfirmed }), blockers: [...(unconfirmed === undefined ? [] : [unconfirmed]),
      ...record.fields.blockingPaths.map(path => `${label(path)} needs review`)],
    ...(record.provenance === undefined ? {} : { manualEntry: true, sourcePageCount: review.revision.seed.review.accounting.manifest.pages.length }),
    fields, warnings: recordWarnings(record, label) };
}

function originalField(field: ReviewField, source: SeedRecord, original: InitialRecord, eidPath: string): ReviewField {
  if (field.key === eidPath && original.assertedEid !== null) return { ...field, value: original.assertedEid };
  if (field.key === "assertedEid") return { ...field, value: "" };
  const answer = source.fields.answers.find(candidate => candidate.path === field.key);
  if (answer === undefined) throw new Error("RUN_REVIEW_FIELD_UNAVAILABLE");
  return { ...field, value: answerText(answer) };
}

function sourcePagesOf(review: OcrReview, record: RevisionRecord, sourcePages: readonly number[], url: (page: number) => string): readonly ReviewSourcePage[] {
  const manifest = review.revision.seed.review.accounting.manifest.pages;
  if (sourcePages.some(number => !manifest.some(page => page.sourcePage === number))) throw new Error("RUN_REVIEW_SOURCE_UNAVAILABLE");
  return (record.provenance === undefined ? manifest.filter(page => sourcePages.includes(page.sourcePage)) : manifest)
    .map(source => ({ page: source.sourcePage, identity: source.image.id, imageUrl: url(source.sourcePage) }));
}

function disposition(review: OcrReview, record: RevisionRecord): Readonly<{ label: string; tone: "success" | "neutral" }> {
  const { revision, approvedSnapshots } = review;
  const approved = approvedSnapshots.some(snapshot => snapshot.revision === revision.revision && snapshot.selectedRecordIds.includes(record.recordId));
  return { label: record.discarded ? "Not approved" : approved ? "Approved" : "Pending", tone: approved ? "success" : "neutral" };
}

export function ocrReviewCards(page: ReviewPage, sourcePageUrl: (runId: string, revision: number, page: number) => string, drafts: Drafts = {}, includes: Readonly<Record<string, boolean>> = {}) {
  const review = page.ocr;
  if (review === undefined) throw new Error("RUN_REVIEW_OCR_UNAVAILABLE");
  const { revision } = review;
  const form = ocrForm(revision.seed.review.formType);
  const initial = initialOcrReviewRecords(revision.seed);
  const url = (number: number) => sourcePageUrl(page.runId, revision.revision, number);
  return revision.records.map(record => {
    const source = revision.seed.review.records.find(candidate => candidate.recordId === record.recordId);
    if (source === undefined && record.provenance === undefined) throw new Error("RUN_REVIEW_SOURCE_UNAVAILABLE");
    const draft = drafts[record.recordId];
    const bindings = record.provenance === undefined ? undefined : operatorPages(record, draft ?? {});
    const sourcePages = bindings === undefined ? ocrRecordSourcePages(revision.seed.review.records, record) : [...new Set(bindings.map(bound => bound.sourcePage))];
    const fields = recordFields(form, record, bindings, draft);
    const model: ReviewRecordView = { ...recordView(review, record, fields, sourcePages),
      kind: form.formType, selected: includes[record.recordId] ?? !record.discarded };
    const original = initial.find(candidate => candidate.recordId === model.id);
    if (record.provenance === undefined && original === undefined) throw new Error("RUN_REVIEW_SOURCE_UNAVAILABLE");
    const eidPath = eidPathOf(form);
    return { record: model, pages: sourcePagesOf(review, record, sourcePages, url), disposition: disposition(review, record),
      original: source === undefined || original === undefined ? undefined : { ...model,
        fields: fields.filter(field => !contactAddressPath(field.key)).map(field => originalField(field, source, original, eidPath)) },
      name: ocrRecordName(record.fields) ?? (record.provenance === undefined ? `Page ${sourcePages[0]}` : "Unnamed record") };
  });
}

type Outcome = Revision["seed"]["review"]["accounting"]["outcomes"][number];

function correctionTarget(page: ReviewPage, recordId: string) {
  const revision = page.ocr?.revision;
  const record = revision?.records.find(candidate => candidate.recordId === recordId);
  const source = revision?.seed.review.records.find(candidate => candidate.recordId === recordId);
  const outcome = revision?.seed.review.accounting.outcomes.find(candidate => candidate.state === "done" && candidate.output.extractionId === source?.extractionId);
  if (revision === undefined || record === undefined || record.provenance === undefined && outcome?.state !== "done") throw new Error("RUN_REVIEW_SOURCE_UNAVAILABLE");
  return { revision, record, outcome };
}

function assertCorrectionPaths(form: OcrFormSpec, record: RevisionRecord, values: FieldValues): void {
  const supportsContactAddress = supportsContactAddressReview(form.formType);
  if (Object.keys(values).some(path => path !== "assertedEid" && !(supportsContactAddress && contactAddressPath(path)) && !form.fields.some(field => field.path === path)
    && !record.provenance?.pages.some(page => sourceField(page.pageKind) === path))) throw new Error("RUN_REVIEW_FIELD_UNAVAILABLE");
}

function correctedEid(record: RevisionRecord, eidPath: string, values: FieldValues): string | null {
  const asserted = values[eidPath] === undefined ? undefined : EidSchema.safeParse(values[eidPath]);
  const assertedEid = asserted === undefined ? record.assertedEid : asserted.success ? asserted.data : null;
  if (eidPath === "assertedEid" && values.assertedEid !== undefined && values.assertedEid !== "" && assertedEid === null) throw new Error("RUN_REVIEW_EMPLOYEE_ID_INVALID");
  return assertedEid;
}

function submittedAnswers(record: RevisionRecord, values: FieldValues): Record<string, SubmittedAnswer> {
  return Object.fromEntries(record.fields.answers.map(answer => {
    const value = values[answer.path];
    if (value !== undefined && answer.state === "absent" && answer.reason === "not-on-form") throw new Error("RUN_REVIEW_FIELD_READ_ONLY");
    const submitted: SubmittedAnswer = value === undefined ? answer.state === "absent" ? { state: "absent", reason: answer.reason }
      : { state: "read", raw: answer.raw, confidence: answer.confidence }
      : value.trim() === "" ? { state: "absent", reason: "blank" } : { state: "read", raw: value, confidence: 1 };
    return [answer.path, submitted];
  }));
}

function extractionCorrection(outcome: Outcome | undefined, answers: Record<string, SubmittedAnswer>,
  identity: { recordId: string; assertedEid: string | null; contactAddress?: OcrReviewRecord["contactAddress"] }) {
  if (outcome?.state !== "done") throw new Error("RUN_REVIEW_SOURCE_UNAVAILABLE");
  const { record: _record, pageFingerprint: _fingerprint, ...metadata } = outcome.output.extraction;
  const admitted = admitOcrExtraction({ ...metadata, record: { answers } });
  if (!admitted.admitted || admitted.extraction.record === null) throw new Error("RUN_REVIEW_CORRECTION_INVALID");
  return OcrReviewCommandRequestSchema.options[0].shape.payload.parse({ ...identity, fields: admitted.extraction.record });
}

export function correctedOcrRecord(page: ReviewPage, recordId: string, values: FieldValues) {
  const { revision, record, outcome } = correctionTarget(page, recordId);
  const form = ocrForm(revision.seed.review.formType);
  assertCorrectionPaths(form, record, values);
  const assertedEid = correctedEid(record, eidPathOf(form), values);
  const answers = submittedAnswers(record, values);
  const contactAddress = supportsContactAddressReview(form.formType) ? correctedContactAddress(record, values) : undefined;
  const identity = { recordId, assertedEid, ...(contactAddress === undefined ? {} : { contactAddress }) };
  if (record.provenance === undefined) return extractionCorrection(outcome, answers, identity);
  const pages = operatorPages(record, values);
  return OcrReviewCommandRequestSchema.options[0].shape.payload.parse({ ...identity, pages,
    fields: operatorOcrFields(revision.seed, pages, answers, record.provenance.createdAt) });
}
