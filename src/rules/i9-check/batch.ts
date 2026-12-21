import { z } from "zod";
import { I9CheckInput, I9RosterRowSchema, i9CheckMatchKey } from "../../models/workflows/i9-check/input.js";
import { I9CheckAccountingSchema, I9CheckPeopleSchema, I9CheckBatchRowsSchema, hasUnresolvedI9Pages } from "../../models/workflows/i9-check/batch.js";
import { ReadI9CheckRequests } from "../../models/workflows/i9-check-start/read-requests.js";
import { ReadI9CheckRows } from "../../models/workflows/i9-check-start/read-rows.js";
import { I9_CHECK_REFERENCE } from "../../models/workflows/i9-check/start.js";
import { deriveItemId } from "../identity/logical-item.js";
import { parseUsOrIsoDate } from "../../models/fields/cell-coercion.js";
import { decodeWorkbookReference, WorkbookReferenceReadSchema } from "../../models/processing/workbooks/read-reference.js";
import type { WorkbookCellValuesSchema } from "../../models/dashboard/workbooks.js";
import { canonicalJsonStringify } from "../validation/canonical-json.js";
import { resolveWorksheetRows } from "../spreadsheets/reference-rows.js";

type Person = z.output<typeof I9CheckPeopleSchema>["people"][number];

export function resolveI9WorksheetRows(read: z.output<typeof WorkbookReferenceReadSchema>) {
  const keys = read.reference.request.keys;
  const sources = read.sources.map(source => ({ referenceDigest: source.referenceDigest, ...decodeWorkbookReference(source.reference) }));
  const first = read.sources[0];
  if (first === undefined || first.referenceDigest !== read.referenceDigest
    || canonicalJsonStringify(first.reference) !== canonicalJsonStringify(read.reference)
    || new Set(sources.map(source => source.referenceDigest)).size !== sources.length
    || sources.some(({ request, snapshot }) => request.typeId !== I9_CHECK_REFERENCE.typeId || snapshot.type.keyFieldId !== "eid"
      || snapshot.rows.length !== keys.length || snapshot.rows.some((row, index) => row.key !== keys[index])
      || canonicalJsonStringify(request.fields) !== canonicalJsonStringify(I9_CHECK_REFERENCE.fields))) {
    throw new Error("i9-check-reference-membership-mismatch");
  }
  return keys.map((key, index) => ({ key, resolution: resolveWorksheetRows(sources.flatMap(({ referenceDigest, snapshot }) =>
    snapshot.rows[index].matches.map(match => ({ ...match, referenceDigest }))), row => row.values) }));
}

export function parseI9RetentionRosterRow(values: z.output<typeof WorkbookCellValuesSchema>, asOf: string) {
  const cell = (field: string) => {
    const value = values[field];
    if (value === undefined) throw new Error("i9-check-reference-field-unavailable");
    return typeof value === "object" && value !== null ? value.value.slice(0, 10) : value;
  };
  const date = cell("separationDate");
  const separationDate = date === null || date === "" ? null : typeof date === "string" ? parseUsOrIsoDate(date, `${asOf}T00:00:00.000Z`) : null;
  if (date !== null && date !== "" && separationDate === null) {
    throw new z.ZodError([{ code: "custom", path: ["separationDate"], message: "i9-check-roster-date-invalid" }]);
  }
  const identifier = (field: string) => {
    const value = cell(field);
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? String(value) : value;
  };
  return I9RosterRowSchema.parse({ eid: identifier("eid"), ppsEid: identifier("ppsEid"), separationDate, action: cell("roster.action") });
}

export function i9CheckPersonRequests({ request, people, reference, choice }: z.output<typeof ReadI9CheckRequests.input>) {
  if (reference === undefined) {
    if (people.hasPeople || choice !== undefined) throw new Error("i9-check-reference-membership-mismatch");
    return ReadI9CheckRequests.output.parse({ people: [], children: [], heldPages: people.heldPages });
  }
  const resolved = resolveI9WorksheetRows(reference);
  const conflicts = resolved.filter(({ resolution }) => resolution.state === "ambiguous");
  if (conflicts.length !== (choice?.rows.length ?? 0) || choice !== undefined && choice.referenceDigest !== reference.referenceDigest
    || resolved.length !== people.people.length || resolved.some(({ key }, index) => key !== people.people[index]?.eid)) {
    throw new Error("i9-check-reference-membership-mismatch");
  }
  const heldPages = [...people.heldPages], eligible: Person[] = [];
  const children = people.people.flatMap((person, index) => {
    const { resolution } = resolved[index];
    const selected = choice?.rows.find(row => row.key === person.eid);
    const match = resolution.state === "resolved" ? resolution.row : resolution.state === "missing" ? undefined
      : resolution.rows.find(row => selected?.referenceDigest === row.referenceDigest && selected.sheetId === row.sheetId && selected.rowId === row.rowId);
    if (resolution.state === "ambiguous" && match === undefined) throw new Error("i9-check-reference-choice-invalid");
    if (match === undefined) {
      heldPages.push(...person.sources.map(source => ({ state: "unresolved-identity" as const, reason: "missing-roster-row" as const, source })));
      if (!person.person.useMatch && person.person.hireDate === undefined) return [];
    }
    const row = match === undefined ? undefined : parseI9RetentionRosterRow(match.values, request.asOf);
    if (row !== undefined && row.eid !== person.eid) throw new Error("i9-check-reference-person-mismatch");
    eligible.push(person);
    return [I9CheckInput.parse({ ocrRunId: person.ocrRunId, recordId: person.recordId, person: person.person,
      asOf: request.asOf, reviewerName: request.reviewerName, roster: { rows: row === undefined ? [] : [row] } })];
  });
  return ReadI9CheckRequests.output.parse({ people: eligible, children, heldPages, reference: reference.reference,
    ...(reference.sources.length > 1 ? { referenceSources: reference.sources } : {}) });
}

export function i9CheckPersonAccounting({ batchKey, prepared, outcomes }: z.output<typeof ReadI9CheckRows.input>) {
  if (outcomes.length !== prepared.children.length || prepared.people.length !== prepared.children.length) throw new Error("i9-check-child-membership-mismatch");
  const people = prepared.people.map((person, index) => {
    const child = prepared.children[index], outcome = outcomes[index];
    if (outcome.itemId !== deriveItemId("i9-check", i9CheckMatchKey(child))) throw new Error("i9-check-child-result-mismatch");
    if (outcome.state !== "done") return { state: "refused" as const, eid: person.eid, sources: person.sources, outcome: outcome.state, runId: outcome.runId };
    const { identity, row } = outcome.output;
    if (row.recordId !== person.recordId) throw new Error("i9-check-child-result-mismatch");
    if (identity.status !== "found") {
      return { state: "refused" as const, eid: person.eid, sources: person.sources, outcome: identity.status, runId: outcome.runId };
    }
    if (row.ucpathEmplId !== identity.eid || row.foundInUcpath !== "Yes") throw new Error("i9-check-child-result-mismatch");
    if (identity.eid !== person.eid) {
      return { state: "refused" as const, eid: person.eid, sources: person.sources, outcome: "identity-conflict" as const, runId: outcome.runId };
    }
    return { state: "verified" as const, eid: person.eid, sources: person.sources, runId: outcome.runId, result: outcome.output };
  });
  const verifiedCount = people.filter(person => person.state === "verified").length;
  const roster = prepared.referenceSources?.map(source => source.reference) ?? (prepared.reference === undefined ? [] : [prepared.reference]);
  return I9CheckAccountingSchema.parse({ batchKey,
    state: people.length > 0 && verifiedCount === people.length && !hasUnresolvedI9Pages(prepared.heldPages) ? "complete" : "partial",
    personCount: people.length, verifiedCount, refusedCount: people.length - verifiedCount, people, heldPages: prepared.heldPages,
    rosterVersions: roster.map(({ request, snapshot }) => ({ libraryId: snapshot.libraryId, sheetId: request.sheetId, version: snapshot.version })),
  });
}

export class I9CheckPartialBatchError extends Error {
  constructor() {
    super("i9-check-person-checks-incomplete");
    this.name = "I9CheckPartialBatchError";
  }
}
export function i9CheckBatchRows(input: z.output<typeof ReadI9CheckRows.input>) {
  const { batchKey, prepared } = input, accounting = i9CheckPersonAccounting(input);
  if (accounting.state === "partial") throw new I9CheckPartialBatchError();
  const people = accounting.people.flatMap(person => person.state === "verified" ? [{ eid: person.eid, sources: person.sources, result: person.result }] : []);
  return I9CheckBatchRowsSchema.parse({ batchKey, personCount: people.length, reference: prepared.reference,
    ...(prepared.referenceSources === undefined ? {} : { referenceSources: prepared.referenceSources }),
    people, tracker: { rows: people.map(person => person.result.row) } });
}
