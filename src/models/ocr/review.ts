import { OcrReviewRecordSchema } from "./review-record.js";
import { z } from "zod";
import type { AdmittedRecord } from "./extraction.js";
import { ocrForm } from "./form-registry.js";
import { hasRetainedAnswerEvidence } from "../workflows/ocr/page-accounting.js";
import { RetainedOcrReviewSeedSchema } from "../workflows/ocr/review-seed.js";
import { OcrResultSchema } from "../workflows/ocr/result.js";
import { CommandIdSchema, EidSchema, FingerprintSchema, IsoInstantSchema, PositiveIntSchema, RunIdSchema, StableRecordIdSchema, type StableRecordId } from "../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { TimelineCheckpointReferenceSchema } from "../events/timeline.js";
import { ArtifactRefSchema } from "../artifacts/artifacts.js";
import { personMatchKey } from "./stack.js";

import { operatorOcrRecordId, retainedBlankOperatorFields } from "./operator-record.js";
export { validateOcrCorrection, operatorOcrRecordId, operatorOcrFields, retainedBlankOperatorFields, blankOperatorOcrFields } from "./operator-record.js";

export const OcrSourceUploadSchema = z.strictObject({
  artifact: ArtifactRefSchema.extend({ mediaType: z.literal("application/pdf"), bytes: z.number().int().positive().max(25 * 1024 * 1024) }),
  fileName: z.string().min(1).max(255), uploadedAt: IsoInstantSchema, uploadedBy: z.literal("local-operator"),
});

export function ocrRecordName(fields: AdmittedRecord): string | null {
  const name = fields.answers.find(answer => ["employee.name", "printedName"].includes(answer.path));
  if (name?.state === "read") return String(name.value);
  const first = fields.answers.find(answer => answer.path === "firstName"), last = fields.answers.find(answer => answer.path === "lastName");
  return first?.state === "read" && last?.state === "read" ? `${last.value}, ${first.value}` : null;
}

export function ocrEmployeeIdAnswer(fields: AdmittedRecord) {
  return fields.answers.find(answer => answer.path === "employee.employeeId" || answer.path === "employeeId");
}
export const OcrIdentityHoldReasonSchema = z.enum(["lookup-failed", "not-looked-up", "no-match", "multiple-matches", "name-differs", "eid-differs", "awaiting-assertion"]);
export const OcrIdentityHoldSchema = z.strictObject({ recordId: StableRecordIdSchema, reason: OcrIdentityHoldReasonSchema });
type OcrSeed = z.output<typeof OcrResultSchema>;
type IdentityAssessment = { readonly eid: z.output<typeof EidSchema> } | { readonly hold: z.output<typeof OcrIdentityHoldReasonSchema> };

function namesAgree(documentName: string | null, observedName: string | null, eidAgrees: boolean): boolean {
  const document = documentName === null ? null : personMatchKey(documentName), observed = observedName === null ? null : personMatchKey(observedName);
  if (document === null || observed === null) return false;
  if (document === observed) return true;
  if (!eidAgrees) return false;
  const documentTokens = document.split(" "), observedTokens = observed.split(" ");
  const [fewer, more] = documentTokens.length <= observedTokens.length ? [documentTokens, observedTokens] : [observedTokens, documentTokens];
  return fewer.every(token => more.includes(token));
}

function lookupStatus(seed: OcrSeed, recordId: StableRecordId) {
  const identities = seed.identities.filter(identity => identity.recordIds.includes(recordId));
  const outcome = identities.length === 1 ? identities[0]?.outcome : undefined;
  if (outcome === undefined) return { hold: "not-looked-up" } as const;
  if (outcome.state !== "done") return { hold: "lookup-failed" } as const;
  if (!("activeStatus" in outcome.output)) return { hold: "not-looked-up" } as const;
  const status = outcome.output.activeStatus;
  if (status.code === "PERSON_LOOKUP_CRM_CHECK_FAILED" && status.details.eid === null) return { hold: "lookup-failed" } as const;
  if (status.ucpathSelection === "ambiguous") return { hold: "multiple-matches" } as const;
  if (status.ucpathSelection !== "resolved" || status.details.ucpath !== "Found" || status.details.foundInUcpath === false) return { hold: "no-match" } as const;
  return { details: status.details };
}

function assessOcrIdentity(
  seed: OcrSeed,
  { recordId, subjectName, fields }: Pick<OcrSeed["review"]["records"][number], "recordId" | "subjectName" | "fields">,
  nameRule: "exact" | "subset",
): IdentityAssessment {
  const status = lookupStatus(seed, recordId);
  if (status.hold !== undefined) return { hold: status.hold };
  const observed = EidSchema.parse(status.details.eid);
  const fieldEid = ocrEmployeeIdAnswer(fields);
  if (fieldEid?.state === "read" && fieldEid.value !== observed) return { hold: "eid-differs" };
  return namesAgree(subjectName, status.details.name, nameRule === "subset" && fieldEid?.state === "read") ? { eid: observed } : { hold: "name-differs" };
}

export function initialOcrReviewRecords(seed: OcrSeed, nameRule: "exact" | "subset" = "subset"): z.output<typeof OcrReviewRecordSchema>[] {
  return seed.review.records.map(record => {
    const assessment = assessOcrIdentity(seed, record, nameRule);
    return { recordId: record.recordId, fields: record.fields, assertedEid: "eid" in assessment ? assessment.eid : null, discarded: false };
  });
}

export function ocrIdentityHolds(revision: Pick<OcrReviewRevision, "seed" | "records">): z.output<typeof OcrIdentityHoldSchema>[] {
  return revision.records.flatMap(record => {
    if (record.assertedEid !== null) return [];
    const assessment = record.provenance === undefined ? assessOcrIdentity(revision.seed, { ...record, subjectName: ocrRecordName(record.fields) }, "subset")
      : { hold: "not-looked-up" as const };
    return [{ recordId: record.recordId, reason: "eid" in assessment ? "awaiting-assertion" as const : assessment.hold }];
  });
}

export const OcrReviewRevisionSchema = z.strictObject({
  id: z.string().min(1), sourceRunId: RunIdSchema, revision: PositiveIntSchema,
  seed: OcrResultSchema.extend({ review: RetainedOcrReviewSeedSchema }),
  records: z.array(OcrReviewRecordSchema),
  origin: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("checkpoint"), key: z.string().min(1), digest: FingerprintSchema, checkpoint: TimelineCheckpointReferenceSchema }),
    z.strictObject({ kind: z.literal("command"), commandId: CommandIdSchema }),
  ]),
  actorId: z.literal("local-operator"), createdAt: IsoInstantSchema,
}).superRefine((record, context) => {
  if (record.id !== `${record.sourceRunId}#${record.revision}`
    || record.seed.review.sourceRunId !== undefined && record.seed.review.sourceRunId !== record.sourceRunId
    || record.records.length < record.seed.review.records.length
    || new Set(record.records.map(entry => entry.recordId)).size !== record.records.length
    || record.seed.review.records.some((entry, index) => entry.recordId !== record.records[index]?.recordId || record.records[index]?.provenance !== undefined)
    || record.records.slice(record.seed.review.records.length).some(entry => entry.provenance === undefined
      || entry.recordId !== operatorOcrRecordId(record.seed, entry.provenance.commandId))
    || record.revision === 1 && record.origin.kind !== "checkpoint") {
    context.addIssue({ code: "custom", message: "OCR revision must retain its exact run, seed and record membership" });
  }
}).superRefine((record, context) => {
  for (const entry of record.records) {
    const fieldEid = ocrEmployeeIdAnswer(entry.fields);
    if (entry.assertedEid !== null && fieldEid?.state === "read" && fieldEid.value !== entry.assertedEid) {
      context.addIssue({ code: "custom", message: "The asserted identity must agree with the corrected employee ID" });
    }
    if (!hasRetainedAnswerEvidence(entry.fields)) context.addIssue({ code: "custom", message: "OCR correction answer fingerprint or paths conflict" });
    checkRecordSource(record, entry, context);
  }
});

function checkRecordSource(record: OcrReviewRevision, entry: OcrReviewRevision["records"][number], context: z.RefinementCtx) {
  if (entry.provenance !== undefined) {
    const { pages } = entry.provenance;
    const form = ocrForm(record.seed.review.formType);
    const blank = retainedBlankOperatorFields(form.formType, entry.fields);
    const creation = record.origin.kind === "command" && record.origin.commandId === entry.provenance.commandId;
    if (pages.length !== form.pageKinds.length || form.pageKinds.some((kind, index) => pages[index]?.pageKind !== kind)
      || pages.some(page => !record.seed.review.accounting.manifest.pages.some(source => source.sourcePage === page.sourcePage))
      || blank.answers.length !== entry.fields.answers.length || blank.answers.some((answer, index) => answer.path !== entry.fields.answers[index]?.path)
      || creation && canonicalJsonStringify(entry.fields) !== canonicalJsonStringify(blank)) context.addIssue({ code: "custom", message: "Operator-added OCR records require their exact fields and original page bindings" });
  } else {
    const source = record.seed.review.records.find(seed => seed.recordId === entry.recordId);
    if (source === undefined || entry.fields.answers.length !== source.fields.answers.length
      || entry.fields.answers.some((answer, index) => answer.path !== source.fields.answers[index]?.path)) {
      context.addIssue({ code: "custom", message: "OCR correction fields do not match their source record" });
    }
  }
}

export type OcrReviewRevision = z.infer<typeof OcrReviewRevisionSchema>;
export const OcrReviewChangeSchema = z.strictObject({ sourcePage: PositiveIntSchema, revision: PositiveIntSchema });

function recordEvidence(seed: OcrReviewRevision["seed"], recordId: OcrReviewRevision["records"][number]["recordId"]) {
  const record = seed.review.records.find(record => record.recordId === recordId);
  if (record === undefined) return null;
  const { issues: _issues, ...facts } = record;
  return { formType: seed.review.formType, record: facts,
    identities: seed.identities.filter(identity => identity.recordIds.includes(recordId)).map(({ recordIds: _recordIds, ...identity }) => identity) };
}

export function rebuildOcrReviewRecords(seed: OcrReviewRevision["seed"], previous?: Pick<OcrReviewRevision, "seed" | "records" | "revision">,
  nameRule: "exact" | "subset" = "subset", previousInitial = previous === undefined ? [] : initialOcrReviewRecords(previous.seed, nameRule)) {
  const initial = initialOcrReviewRecords(seed, nameRule);
  const unchanged = new Set<string>();
  const manual = previous?.records.filter(record => record.provenance !== undefined) ?? [];
  if (manual.some(record => record.provenance?.pages.some(binding => {
    const original = previous?.seed.review.accounting.manifest.pages.find(page => page.sourcePage === binding.sourcePage);
    const current = seed.review.accounting.manifest.pages.find(page => page.sourcePage === binding.sourcePage);
    return original === undefined || current === undefined || canonicalJsonStringify(original) !== canonicalJsonStringify(current);
  }))) throw new Error("ocr-operator-record-source-changed");
  return { records: [...initial.map(record => {
    const prior = previous?.records.find(prior => prior.recordId === record.recordId);
    if (previous === undefined || prior === undefined || canonicalJsonStringify(recordEvidence(previous.seed, record.recordId))
      !== canonicalJsonStringify(recordEvidence(seed, record.recordId))) return record;
    unchanged.add(record.recordId);
    return prior;
  }), ...manual],
    invalidatedCorrections: previous?.records.flatMap(record => {
      if (record.provenance !== undefined) return [];
      if (unchanged.has(record.recordId) || canonicalJsonStringify(record) === canonicalJsonStringify(previousInitial.find(prior => prior.recordId === record.recordId))) return [];
      const source = previous.seed.review.records.find(source => source.recordId === record.recordId);
      if (source === undefined) throw new Error("ocr-review-record-source-missing");
      return [{ recordId: record.recordId, sourcePage: source.sourcePage, revision: previous.revision + 1 }];
    }) ?? [] };
}

export function ocrReviewDigest(revision: OcrReviewRevision): string {
  return sha256Hex(`relay:ocr-review:v1\0${canonicalJsonStringify(OcrReviewRevisionSchema.parse(revision))}`);
}

export const OcrApprovedSnapshotSchema = z.strictObject({
  snapshotId: CommandIdSchema, sourceRunId: RunIdSchema, revision: PositiveIntSchema,
  reviewDigest: FingerprintSchema,
  selectedRecordIds: z.array(StableRecordIdSchema).min(1),
  records: z.array(OcrReviewRecordSchema).min(1),
  approvedBy: z.literal("local-operator"), approvedAt: IsoInstantSchema,
}).superRefine((snapshot, context) => {
  if (snapshot.selectedRecordIds.length !== snapshot.records.length
    || new Set(snapshot.selectedRecordIds).size !== snapshot.selectedRecordIds.length
    || snapshot.records.some((record, index) => record.recordId !== snapshot.selectedRecordIds[index]
      || record.discarded || record.fields.blockingPaths.length > 0 || record.assertedEid === null)) {
    context.addIssue({ code: "custom", message: "An OCR snapshot requires an exact nonempty ready selection with asserted identities" });
  }
});
export type OcrApprovedSnapshot = z.infer<typeof OcrApprovedSnapshotSchema>;
export function ocrSnapshotDigest(snapshot: OcrApprovedSnapshot): string {
  const { approvedAt: _at, approvedBy: _by, ...content } = OcrApprovedSnapshotSchema.parse(snapshot);
  return sha256Hex(`relay:ocr-approved:v1\0${canonicalJsonStringify(content)}`);
}
