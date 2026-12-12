import { z } from "zod";
import { AdmittedRecordSchema, type AdmittedRecord } from "../../ocr/extraction.js";
import type { OcrFormType } from "../../ocr/form-registry.js";
import { groupStack, personMatchKey } from "../../ocr/stack.js";
import { EidSchema, FingerprintSchema, StableRecordIdSchema } from "../../../rules/identity/ids.js";
import { matchRosterSubjects, type RosterSubjectMatch, RosterSubjectMatchSchema } from "../../../rules/matching/roster-match.js";
import type { OcrReviewSeedInput } from "./review-seed.js";

export const OcrReviewRecordSeedSchema = z.strictObject({
  recordId: StableRecordIdSchema,
  sourcePage: z.number().int().positive(),
  extractionId: FingerprintSchema,
  fields: AdmittedRecordSchema,
  subjectName: z.string().min(1).nullable(),
  assertedEid: EidSchema.nullable(),
  identitySource: z.enum(["document", "operator"]),
  rosterMatch: RosterSubjectMatchSchema.nullable(),
  lookup: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("required"), name: z.string().min(1).nullable(), eid: EidSchema.nullable() }),
    z.strictObject({ state: z.literal("unavailable"), reason: z.literal("missing-identity") }),
  ]),
  issues: z.array(z.enum(["mandatory-fields", "duplicate-subject", "unidentified-subject", "identity-unverified"])).min(1),
});

export const OcrPageDispositionSchema = z.strictObject({
  sourcePage: z.number().int().positive(),
  disposition: z.enum(["record", "blank", "boilerplate", "unrelated", "wrong-form", "failed", "cancelled", "blocked", "manual-entry"]),
});

function fieldText(record: AdmittedRecord, path: string): string | null {
  const answer = record.answers.find(answer => answer.path === path);
  return answer?.state === "read" && typeof answer.value === "string" ? answer.value : null;
}

export function subjectName(record: AdmittedRecord, formType: OcrFormType): string | null {
  if (formType === "emergency-contact") return fieldText(record, "employee.name");
  if (formType === "oath") return fieldText(record, "printedName");
  const last = fieldText(record, "lastName"), first = fieldText(record, "firstName");
  return last === null || first === null ? null : `${last}, ${first}`;
}

export function pageDispositions(accounting: OcrReviewSeedInput["accounting"]) {
  if ("manualEntry" in accounting) {
    return accounting.manifest.pages.map(page => OcrPageDispositionSchema.parse({
      sourcePage: page.sourcePage, disposition: "manual-entry",
    }));
  }
  return accounting.outcomes.map((outcome, index) => OcrPageDispositionSchema.parse({
    sourcePage: index + 1,
    disposition: outcome.state !== "done" ? outcome.state : outcome.output.extraction.record !== null ? "record"
      : ["blank", "boilerplate", "unrelated"].includes(outcome.output.extraction.pageKind) ? outcome.output.extraction.pageKind : "wrong-form",
  }));
}

export function employeeId(fields: AdmittedRecord, formType: OcrFormType) {
  return formType === "i9" ? null : fieldText(fields, formType === "oath" ? "employeeId" : "employee.employeeId");
}

function matchRecord(roster: OcrReviewSeedInput["roster"], recordId: z.infer<typeof StableRecordIdSchema>,
  name: string | null, assertedEid: z.infer<typeof EidSchema> | null) {
  const rosterMatch = roster === null ? null : matchRosterSubjects([{ subjectId: recordId,
    ...(name === null ? {} : { name }), ...(assertedEid === null ? {} : { eid: assertedEid }) }], roster.rows);
  const match = rosterMatch === null ? null : rosterMatch[0];
  if (match === undefined) throw new Error("OCR roster matcher returned no disposition for a record");
  return match;
}

function reviewLookup(name: string | null, assertedEid: string | null, match: RosterSubjectMatch | null) {
  return name === null && assertedEid === null ? { state: "unavailable", reason: "missing-identity" }
    : { state: "required", name, eid: assertedEid ?? match?.matchedEid ?? null };
}

export function deriveReview({ accounting, roster }: OcrReviewSeedInput) {
  const { formType } = accounting;
  const pages = pageDispositions(accounting);
  const classified = accounting.outcomes.flatMap((outcome, index) => outcome.state !== "done" ? [] : [{
    sourcePage: index + 1, pageKind: outcome.output.extraction.pageKind,
    subjectName: outcome.output.extraction.record === null ? null : subjectName(outcome.output.extraction.record, formType),
  }]);
  const grouping = groupStack({ pages: classified }, formType);
  const records = accounting.outcomes.flatMap((outcome, index) => {
    if (outcome.state !== "done") return [];
    const { extractionId, extraction } = outcome.output;
    const fields = extraction.record;
    if (fields === null) return [];
    const name = subjectName(fields, formType);
    const eid = employeeId(fields, formType);
    const assertedEid = eid === null ? null : EidSchema.parse(eid);
    const recordId = StableRecordIdSchema.parse(`${accounting.manifest.document.sha256}#${formType}#${index + 1}`);
    const match = matchRecord(roster, recordId, name, assertedEid);
    const key = name === null ? null : personMatchKey(name);
    const duplicate = key !== null && grouping.subjects.some(subject => subject.matchKey === key && subject.completeness === "duplicate");
    return [OcrReviewRecordSeedSchema.parse({ recordId, sourcePage: index + 1, extractionId, fields, subjectName: name, assertedEid,
      identitySource: extraction.source.kind === "operator" ? "operator" : "document", rosterMatch: match,
      lookup: reviewLookup(name, assertedEid, match),
      issues: [...(fields.blockingPaths.length > 0 ? ["mandatory-fields"] : []),
        ...(duplicate ? ["duplicate-subject"] : []), ...(key === null ? ["unidentified-subject"] : []), "identity-unverified"],
    })];
  });
  return { pages, grouping, records };
}
