import { z } from "zod";
import { ArtifactIdSchema, CommandIdSchema, EidSchema, FingerprintSchema, ItemIdSchema, RunIdSchema, StableRecordIdSchema } from "../../../rules/identity/ids.js";
import { OcrPageKindSchema } from "../../ocr/form-registry.js";
import { OcrPageDispositionSchema } from "../ocr/review-records.js";
import { OcrReviewCheckpointSchema } from "../ocr/review-seed.js";
import { WorkbookReferenceReadSchema } from "../../processing/workbooks/read-reference.js";
import { WorkflowWorkbookResultSchema } from "../../processing/workbooks/read-result.js";
import { I9CheckRowsSchema } from "./check.js";
import { ReadRetentionRow } from "./read-retention-row.js";
import { I9CheckPersonSchema, I9RosterRowSchema } from "./input.js";
import { I9_CHECK_REFERENCE, I9_CHECK_START_EXAMPLE } from "./start.js";
import { CANONICAL_FIELDS } from "../../fields/registry.js";
import { WorkbookIdSchema, WorkbookRevisionSchema } from "../../dashboard/workbooks.js";
import { deriveStableUuid } from "../../../rules/identity/stable-uuid.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";

const section = OcrPageKindSchema.extract(["i9-section1", "i9-section2"]);
const pageDisposition = z.enum([...OcrPageDispositionSchema.shape.disposition.options, "missing"]);
const pageChild = OcrReviewCheckpointSchema.shape.accounting.options[0].shape.outcomes.element;
const ignoredDispositions = new Set(["blank", "boilerplate", "unrelated", "wrong-form"]);
export const I9CheckSourceSchema = z.strictObject({
  documentId: ArtifactIdSchema, documentSha256: FingerprintSchema, ocrRunId: RunIdSchema,
  readingId: ItemIdSchema, snapshotId: CommandIdSchema, revision: z.number().int().positive(), reviewDigest: FingerprintSchema,
  recordId: StableRecordIdSchema.nullable(), originalRecordId: StableRecordIdSchema.optional(), sourcePage: z.number().int().positive(),
  section: section.nullable(), pageKind: OcrPageKindSchema.nullable(), disposition: pageDisposition,
  child: pageChild.nullable(), approvedSection: section.optional(),
}).refine(source => source.section === (section.safeParse(source.pageKind).data ?? null),
  "The source section must match the observed OCR page kind");
export const I9CheckPersonSeedSchema = z.strictObject({
  eid: EidSchema, ocrRunId: RunIdSchema, recordId: z.string().min(1),
  person: I9CheckPersonSchema, sources: z.array(I9CheckSourceSchema).min(1),
});
const heldPage = z.strictObject({
  state: z.enum(["unresolved-identity", "incomplete-section", "failed", "cancelled", "blocked", "missing", "ignored"]),
  source: I9CheckSourceSchema, reason: z.literal("missing-roster-row").optional(),
}).refine(page => page.state !== "ignored" || ignoredDispositions.has(page.source.disposition),
  "Only pages outside the I-9 check may be ignored");
export const hasUnresolvedI9Pages = (pages: z.output<typeof heldPage>[]) => pages.some(page => page.state !== "ignored");
const uniqueSources = (sources: z.output<typeof I9CheckSourceSchema>[]) =>
  new Set(sources.map(source => JSON.stringify([source.documentId, source.sourcePage]))).size === sources.length;
const uniqueAccountedSources = (
  people: readonly { sources: z.output<typeof I9CheckSourceSchema>[] }[],
  pages: readonly z.output<typeof heldPage>[],
) => {
  const personSources = people.flatMap(person => person.sources);
  const keys = new Set(personSources.map(source => JSON.stringify([source.documentId, source.sourcePage])));
  return uniqueSources(personSources) && uniqueSources(pages.map(page => page.source))
    && pages.every(page => (page.state === "unresolved-identity" && page.reason === "missing-roster-row")
      || !keys.has(JSON.stringify([page.source.documentId, page.source.sourcePage])));
};
export const I9CheckPeopleSchema = z.strictObject({
  hasPeople: z.boolean(), people: z.array(I9CheckPersonSeedSchema), heldPages: z.array(heldPage),
}).refine(value => value.hasPeople === (value.people.length > 0)
  && new Set(value.people.map(person => person.eid)).size === value.people.length
  && uniqueSources([...value.people.flatMap(person => person.sources), ...value.heldPages.map(page => page.source)]),
"Each reviewed source page and approved person appears once per batch");
const exampleEid = CANONICAL_FIELDS.eid.schema.parse(CANONICAL_FIELDS.eid.examples[0]);
export const I9_CHECK_PERSON_EXAMPLE = I9CheckPersonSeedSchema.parse({
  eid: exampleEid, ocrRunId: "00000000-0000-4000-8000-000000000001", recordId: deriveStableUuid("i9-check-person", exampleEid),
  person: { name: "Example, Person", firstName: "Person", lastName: "Example", sourcePages: [1], useMatch: false },
  sources: [{ documentId: I9_CHECK_START_EXAMPLE.documents[0].document.id,
    documentSha256: I9_CHECK_START_EXAMPLE.documents[0].document.sha256,
    ocrRunId: "00000000-0000-4000-8000-000000000001", snapshotId: "00000000-0000-4000-8000-000000000002",
    readingId: I9_CHECK_START_EXAMPLE.documents[0].readingId, revision: 1, reviewDigest: "a".repeat(64),
    recordId: `${I9_CHECK_START_EXAMPLE.documents[0].document.sha256}#i9#1`, sourcePage: 1,
    section: "i9-section1", pageKind: "i9-section1", disposition: "record", child: {
      state: "done", runId: "00000000-0000-4000-8000-000000000003", itemId: "00000000-0000-4000-8000-000000000004", extractionId: "b".repeat(64),
    } }],
});
export const I9_CHECK_ROSTER_ROW_EXAMPLE = I9RosterRowSchema.parse({
  eid: exampleEid, ppsEid: "000012345", separationDate: "2021-11-01", action: "TER",
});
export const I9_CHECK_REFERENCE_EXAMPLE = WorkbookReferenceReadSchema.shape.reference.parse({
  request: { typeId: "action-history", libraryId: "reference-library", sheetId: "history", expectedVersion: 1, keys: [I9_CHECK_PERSON_EXAMPLE.eid], fields: [...I9_CHECK_REFERENCE.fields] },
  snapshot: { libraryId: "reference-library", version: 1,
    type: { id: "action-history", name: "Action History", keyFieldId: "eid", fields: [...I9_CHECK_REFERENCE.fields], defaultWorkbookId: "reference-library" },
    worksheets: [{ sheetId: "history", name: "Action History" }], rows: [{ key: exampleEid, state: "matched", matches: [{
      sheetId: "history", rowId: "example-row", values: [
        { fieldId: "eid", value: exampleEid }, { fieldId: "ppsEid", value: I9_CHECK_ROSTER_ROW_EXAMPLE.ppsEid },
        { fieldId: "separationDate", value: I9_CHECK_ROSTER_ROW_EXAMPLE.separationDate },
        { fieldId: "roster.action", value: I9_CHECK_ROSTER_ROW_EXAMPLE.action },
      ],
    }] }],
  },
});

export const I9_CHECK_BATCH_TASK_POLICY = {
  effect: "read", errorCodes: ["I9_CHECK_DATA_INVALID", "WORKBOOK_INVALID"],
  subject: { kind: "none", reason: "Derives source-bound batch facts from approved records and captured reference observations" },
  freshness: { defaultMaxAgeMs: Infinity, defaultOverride: "forbidden" }, provenance: { default: "derived" }, scenarios: [],
} as const;

export const I9CheckReferenceSourcesSchema = WorkbookReferenceReadSchema.shape.sources.min(2).optional();

const accountedPerson = { eid: EidSchema, sources: z.array(I9CheckSourceSchema).min(1), runId: RunIdSchema };
const matchesVerifiedIdentity = ({ eid, result }: { eid: z.output<typeof EidSchema>; result: z.output<typeof ReadRetentionRow.output> }) =>
  result.identity.status === "found" && result.identity.eid === eid;
const verifiedIdentityMessage = "A verified person requires an exact UCPath identity match";

export const I9CheckBatchRowsSchema = z.strictObject({
  batchKey: FingerprintSchema, personCount: z.number().int().positive(), tracker: I9CheckRowsSchema,
  reference: WorkbookReferenceReadSchema.shape.reference, referenceSources: I9CheckReferenceSourcesSchema,
  people: z.array(z.strictObject({ eid: EidSchema, sources: z.array(I9CheckSourceSchema).min(1), result: ReadRetentionRow.output })
    .refine(matchesVerifiedIdentity, verifiedIdentityMessage)).min(1),
}).refine(value => value.personCount === value.people.length && value.personCount === value.tracker.rows.length
  && new Set(value.people.map(person => person.eid)).size === value.personCount
  && new Set(value.tracker.rows.map(row => row.recordId)).size === value.personCount
  && value.tracker.rows.every((row, index) => canonicalJsonStringify(row) === canonicalJsonStringify(value.people[index].result.row)),
"Every approved person requires one matching result row")
  .refine(({ people }) => uniqueSources(people.flatMap(person => person.sources)),
    "Each published source page must appear exactly once")
  .refine(({ reference, referenceSources, people, personCount }) => {
    const references = [reference, ...(referenceSources?.map(source => source.reference) ?? [])];
    const matchedKeys = new Set(references.flatMap(source => source.snapshot.rows.filter(row => row.matches.length > 0).map(row => row.key)));
    return reference.request.keys.length === personCount
      && people.every((person, index) => person.eid === reference.request.keys[index] && matchedKeys.has(person.eid));
  }, "Every published person requires a captured roster match");
const verifiedResultExample = ReadRetentionRow.output.parse({
  identity: { status: "found", eid: exampleEid, name: I9_CHECK_PERSON_EXAMPLE.person.name },
  row: { recordId: I9_CHECK_PERSON_EXAMPLE.recordId, employeeName: I9_CHECK_PERSON_EXAMPLE.person.name,
    ppsEid: I9_CHECK_ROSTER_ROW_EXAMPLE.ppsEid, ucpathEmplId: exampleEid, hireDate: "",
    separationDate: I9_CHECK_ROSTER_ROW_EXAMPLE.separationDate, foundInUcpath: "Yes", action: "Keep",
    reviewerName: I9_CHECK_START_EXAMPLE.reviewerName, notes: "Shred on 2026-11-02" },
});
export const I9_CHECK_BATCH_ROWS_EXAMPLE = I9CheckBatchRowsSchema.parse({ batchKey: "a".repeat(64), personCount: 1,
  tracker: { rows: [verifiedResultExample.row] }, reference: I9_CHECK_REFERENCE_EXAMPLE,
  people: [{ eid: I9_CHECK_PERSON_EXAMPLE.eid, sources: I9_CHECK_PERSON_EXAMPLE.sources, result: verifiedResultExample }],
});

export const I9CheckStartResultSchema = I9CheckBatchRowsSchema.safeExtend({ workbook: WorkflowWorkbookResultSchema.options[0] });

const I9CheckPersonAccountSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("verified"), ...accountedPerson, result: ReadRetentionRow.output })
    .refine(matchesVerifiedIdentity, verifiedIdentityMessage),
  z.strictObject({ state: z.literal("refused"), ...accountedPerson, outcome: z.enum(["failed", "cancelled", "blocked", "ambiguous", "not-found", "identity-conflict"]) }),
]);
export const I9CheckAccountingSchema = z.strictObject({
  batchKey: FingerprintSchema, state: z.enum(["complete", "partial"]), personCount: z.number().int().nonnegative(),
  verifiedCount: z.number().int().nonnegative(), refusedCount: z.number().int().nonnegative(),
  people: z.array(I9CheckPersonAccountSchema), heldPages: z.array(heldPage),
  rosterVersions: z.array(z.strictObject({ libraryId: WorkbookIdSchema, sheetId: WorkbookIdSchema, version: WorkbookRevisionSchema })),
}).refine(value => value.personCount === value.people.length
  && new Set(value.people.map(person => person.eid)).size === value.personCount
  && value.verifiedCount === value.people.filter(person => person.state === "verified").length
  && value.refusedCount === value.personCount - value.verifiedCount
  && uniqueAccountedSources(value.people, value.heldPages)
  && (value.personCount === 0 || value.rosterVersions.length > 0)
  && value.state === (value.personCount > 0 && value.refusedCount === 0 && !hasUnresolvedI9Pages(value.heldPages) ? "complete" : "partial"),
"Every approved person is accounted for once as verified or refused");
export const I9_CHECK_ACCOUNTING_EXAMPLE = I9CheckAccountingSchema.parse({ batchKey: "a".repeat(64), state: "complete",
  personCount: 1, verifiedCount: 1, refusedCount: 0, heldPages: [],
  rosterVersions: [{ libraryId: "reference-library", sheetId: "history", version: 1 }],
  people: [{ state: "verified", eid: I9_CHECK_PERSON_EXAMPLE.eid, sources: I9_CHECK_PERSON_EXAMPLE.sources,
    runId: "00000000-0000-4000-8000-000000000005", result: verifiedResultExample }],
});
