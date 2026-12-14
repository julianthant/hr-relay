import { z } from "zod";
import { ArtifactRefSchema } from "../../artifacts/artifacts.js";
import { OcrFormTypeSchema } from "../../ocr/form-registry.js";
import { StackGroupingSchema } from "../../ocr/stack.js";
import { FingerprintSchema, IsoInstantSchema, RunIdSchema } from "../../../rules/identity/ids.js";
import { RosterRowFactsSchema } from "../../../rules/matching/roster-match.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { OcrPageAccountingSchema, OcrReadPageAccountingSchema, OcrManualEntryAccountingSchema, OcrPageOutcomeSchema, RetainedOcrPageAccountingSchema, type OcrPageReading } from "./page-accounting.js";
import { OcrWorkbookRosterEvidenceSchema } from "./roster.js";
import {
  deriveReview, employeeId, OcrPageDispositionSchema, OcrReviewRecordSeedSchema, pageDispositions, subjectName,
} from "./review-records.js";

export { OcrReviewRecordSeedSchema } from "./review-records.js";

const OcrArtifactRosterEvidenceSchema = z.strictObject({
  artifact: ArtifactRefSchema,
  readAt: IsoInstantSchema,
  rows: z.array(RosterRowFactsSchema),
}).superRefine((roster, context) => {
  if (new Set(roster.rows.map(row => row.sourceRow)).size !== roster.rows.length) {
    context.addIssue({ code: "custom", message: "OCR roster evidence contains duplicate source rows" });
  }
});
export const OcrRosterEvidenceSchema = z.union([OcrWorkbookRosterEvidenceSchema, OcrArtifactRosterEvidenceSchema]);

export const OcrReviewSeedInputSchema = z.strictObject({
  sourceRunId: RunIdSchema.optional(),
  accounting: OcrPageAccountingSchema,
  roster: OcrRosterEvidenceSchema.nullable(),
});
export type OcrReviewSeedInput = z.infer<typeof OcrReviewSeedInputSchema>;

export const OcrReviewSeedSchema = OcrReviewSeedInputSchema.extend({
  formType: OcrFormTypeSchema,
  pages: z.array(OcrPageDispositionSchema).min(1),
  grouping: StackGroupingSchema,
  records: z.array(OcrReviewRecordSeedSchema),
}).superRefine((seed, context) => {
  const source = OcrReviewSeedInputSchema.safeParse({ sourceRunId: seed.sourceRunId, accounting: seed.accounting, roster: seed.roster });
  if (!source.success) return;
  if (seed.formType !== source.data.accounting.formType) {
    context.addIssue({ code: "custom", message: "OCR review form does not match its page accounting" });
  }
  const expected = deriveReview(source.data);
  if (canonicalJsonStringify({ pages: seed.pages, grouping: seed.grouping, records: seed.records }) !== canonicalJsonStringify(expected)) {
    context.addIssue({ code: "custom", message: "OCR review seed does not match its retained page and roster evidence" });
  }
});
export type OcrReviewSeed = z.infer<typeof OcrReviewSeedSchema>;

function mismatchedPage(seed: OcrReviewSeed, record: OcrReviewSeed["records"][number], sourcePage: number | undefined) {
  const { accounting, formType } = seed;
  const outcome = accounting.outcomes[record.sourcePage - 1];
  return outcome?.state !== "done" || record.sourcePage !== sourcePage
    || record.recordId !== `${accounting.manifest.document.sha256}#${formType}#${record.sourcePage}`
    || record.extractionId !== outcome.output.extractionId
    || record.identitySource !== (outcome.output.extraction.source.kind === "operator" ? "operator" : "document")
    || canonicalJsonStringify(record.fields) !== canonicalJsonStringify(outcome.output.extraction.record)
    || record.subjectName !== subjectName(record.fields, formType)
    || record.assertedEid !== employeeId(record.fields, formType);
}

function checkRetainedRecords(seed: OcrReviewSeed, dataPages: OcrReviewSeed["pages"], context: z.RefinementCtx) {
  const { roster } = seed;
  const rosterEids = new Set(roster?.rows.map(row => row.eid));
  for (const [index, record] of seed.records.entries()) {
    if (mismatchedPage(seed, record, dataPages[index]?.sourcePage)
      || (record.rosterMatch === null) !== (roster === null)
      || record.rosterMatch !== null && (record.rosterMatch.subjectId !== record.recordId
        || record.rosterMatch.matchedEid !== null && !rosterEids.has(record.rosterMatch.matchedEid))) {
      context.addIssue({ code: "custom", message: "OCR review record does not match its retained page or roster" });
    }
  }
}

export const RetainedOcrReviewSeedSchema = z.strictObject({ ...OcrReviewSeedSchema.shape,
  accounting: RetainedOcrPageAccountingSchema,
}).superRefine((seed, context) => {
  const { accounting, formType, grouping } = seed;
  const pages = pageDispositions(accounting);
  const dataPages = pages.filter(page => page.disposition === "record");
  const groups = [...grouping.subjects.flatMap(subject => subject.pages), ...grouping.otherForms, ...grouping.dataless];
  const groupedPages = [...groups.map(page => page.sourcePage), ...grouping.unidentified].sort((a, b) => a - b);
  if (formType !== accounting.formType || formType !== grouping.formType
    || canonicalJsonStringify(pages) !== canonicalJsonStringify(seed.pages)
    || canonicalJsonStringify(groupedPages) !== canonicalJsonStringify(accounting.outcomes.flatMap((outcome, index) => outcome.state === "done" ? [index + 1] : []))
    || groups.some(page => {
      const outcome = accounting.outcomes[page.sourcePage - 1];
      return outcome?.state !== "done" || outcome.output.extraction.pageKind !== page.pageKind;
    }) || dataPages.length !== seed.records.length) {
    context.addIssue({ code: "custom", message: "OCR review does not match its retained page membership" });
  }
  checkRetainedRecords(seed, dataPages, context);
});

export const RetainedOcrArtifactRosterSeedSchema = RetainedOcrReviewSeedSchema.safeExtend({ roster: OcrArtifactRosterEvidenceSchema.nullable() });

export function buildOcrReviewSeed(candidate: OcrReviewSeedInput): OcrReviewSeed {
  const input = OcrReviewSeedInputSchema.parse(candidate);
  return deepFreeze(OcrReviewSeedSchema.parse({ ...input, formType: input.accounting.formType, ...deriveReview(input) }));
}

const [donePage, ...unreadPages] = OcrPageOutcomeSchema.options;
const { output: _reading, ...doneRef } = donePage.shape;
const { rows: _workbookRows, ...workbookRosterRef } = OcrWorkbookRosterEvidenceSchema.shape;
const { rows: _artifactRows, ...artifactRosterRef } = OcrArtifactRosterEvidenceSchema.shape;
const { fields: _fields, ...recordRef } = OcrReviewRecordSeedSchema.shape;
const compactReadAccounting = z.strictObject({ ...OcrReadPageAccountingSchema.shape,
  outcomes: z.array(z.discriminatedUnion("state", [z.strictObject({ ...doneRef, extractionId: FingerprintSchema }), ...unreadPages])).min(1),
});
export const OcrReviewCheckpointSchema = z.strictObject({ ...OcrReviewSeedSchema.shape,
  accounting: z.union([compactReadAccounting, OcrManualEntryAccountingSchema]),
  roster: z.union([z.strictObject(workbookRosterRef), z.strictObject(artifactRosterRef)]).nullable(),
  records: z.array(z.strictObject(recordRef)),
});
export const PreManualOcrReviewCheckpointSchema = OcrReviewCheckpointSchema.extend({
  accounting: compactReadAccounting,
  pages: z.array(OcrPageDispositionSchema.extend({ disposition: OcrPageDispositionSchema.shape.disposition.exclude(["manual-entry"]) })).min(1),
});
export type OcrReviewCheckpoint = z.infer<typeof OcrReviewCheckpointSchema>;

export function compactOcrReviewSeed({ roster, accounting, records, ...seed }: OcrReviewSeed): OcrReviewCheckpoint {
  const { rows: _rows, ...rosterRef } = roster ?? { rows: [] };
  return OcrReviewCheckpointSchema.parse({ ...seed, roster: roster === null ? null : rosterRef,
    accounting: { ...accounting, outcomes: accounting.outcomes.map(outcome => outcome.state !== "done" ? outcome
      : { state: outcome.state, runId: outcome.runId, itemId: outcome.itemId, extractionId: outcome.output.extractionId }) },
    records: records.map(({ fields: _recordFields, ...record }) => record) });
}

export function hydrateOcrReviewSeed(checkpoint: OcrReviewCheckpoint, reading: (extractionId: string) => OcrPageReading | undefined,
  roster: OcrReviewSeed["roster"], mode: "current" | "retained" = "current"): OcrReviewSeed {
  const { sourceRunId, accounting } = checkpoint;
  const outcomes = accounting.outcomes.map(outcome => {
    if (outcome.state !== "done") return outcome;
    const output = reading(outcome.extractionId);
    if (output === undefined) throw new Error("OCR review checkpoint names a page reading that is not retained.");
    return { state: outcome.state, runId: outcome.runId, itemId: outcome.itemId, output };
  });
  const input = { ...(sourceRunId === undefined ? {} : { sourceRunId }), roster,
    accounting: "manualEntry" in accounting ? accounting : { ...accounting, outcomes } };
  const seed = mode === "current" ? buildOcrReviewSeed(input) : RetainedOcrReviewSeedSchema.parse({ ...checkpoint, ...input,
    records: checkpoint.records.map(record => {
      const outcome = outcomes[record.sourcePage - 1];
      return { ...record, fields: outcome?.state === "done" ? outcome.output.extraction.record : undefined };
    }) });
  if (canonicalJsonStringify(compactOcrReviewSeed(seed)) !== canonicalJsonStringify(checkpoint)) {
    throw new Error("OCR review checkpoint does not match its retained page readings and roster.");
  }
  return seed;
}
