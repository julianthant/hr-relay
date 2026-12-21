import { z } from "zod";
import { I9CheckInput, I9RosterRowSchema, i9CheckMatchKey } from "../../models/workflows/i9-check/input.js";
import { I9CheckAccountingSchema, I9CheckPeopleSchema, I9CheckBatchRowsSchema } from "../../models/workflows/i9-check/batch.js";
import { ReadI9CheckPeople } from "../../models/workflows/i9-check-start/read-people.js";
import { ReadI9CheckRequests } from "../../models/workflows/i9-check-start/read-requests.js";
import { ReadI9CheckRows } from "../../models/workflows/i9-check-start/read-rows.js";
import { I9_CHECK_REFERENCE } from "../../models/workflows/i9-check/start.js";
import { deriveItemId } from "../identity/logical-item.js";
import { deriveStableUuid } from "../identity/stable-uuid.js";
import { parseUsOrIsoDate } from "../../models/fields/cell-coercion.js";
import { decodeWorkbookReference, WorkbookReferenceReadSchema } from "../../models/processing/workbooks/read-reference.js";
import type { WorkbookCellValuesSchema } from "../../models/dashboard/workbooks.js";
import { canonicalJsonStringify } from "../validation/canonical-json.js";
import { resolveWorksheetRows } from "../spreadsheets/reference-rows.js";

type Person = z.output<typeof I9CheckPeopleSchema>["people"][number];
const mergeFields = ["firstName", "lastName", "dob", "ssn", "hireDate"] as const;
type ApprovedInput = z.output<typeof ReadI9CheckPeople.input>;
type ApprovedSource = Extract<ApprovedInput["selection"], { state: "ready" }>["sources"][number];
type HeldPage = z.output<typeof I9CheckPeopleSchema>["heldPages"][number];

function reviewedPageBinding(review: ApprovedSource["review"], recordId: string, sections: ReadonlyMap<number, string>) {
  const original = review.records.find(entry => entry.recordId === recordId);
  if (original === undefined) throw new Error("ocr-review-record-source-missing");
  return [{ sourcePage: original.sourcePage, pageKind: sections.get(original.sourcePage) }];
}
function collectPeople(source: ApprovedSource, request: ApprovedInput["request"], people: Map<string, Person>, heldPages: HeldPage[]) {
  const { review, snapshot } = source, document = review.accounting.manifest.document;
  const sections = new Map(review.grouping.subjects.flatMap(subject => subject.pages.map(page => [page.sourcePage, page.pageKind] as const)));
  const coordinates = { documentId: document.id, documentSha256: document.sha256, ocrRunId: snapshot.sourceRunId, snapshotId: snapshot.snapshotId };
  const covered = new Set<number>();
  for (const record of snapshot.records) {
    const sources = (record.provenance?.pages ?? reviewedPageBinding(review, record.recordId, sections)).map(({ sourcePage, pageKind }) => {
      const originalKind = sections.get(sourcePage);
      if (originalKind !== undefined && originalKind !== pageKind) throw new Error("i9-check-source-section-mismatch");
      return { ...coordinates, recordId: record.recordId, sourcePage,
        section: pageKind === "i9-section1" || pageKind === "i9-section2" ? pageKind : null };
    });
    for (const { sourcePage } of sources) covered.add(sourcePage);
    const values = new Map(record.fields.answers.flatMap(answer => answer.state === "read" && typeof answer.value === "string"
      ? [[answer.path === "dateOfBirth" ? "dob" : answer.path, answer.value] as const] : []));
    const firstName = values.get("firstName"), lastName = values.get("lastName");
    if (record.assertedEid === null) throw new Error("i9-check-approved-record-unavailable");
    if (firstName === undefined || lastName === undefined || sources.some(page => page.section === null)) {
      heldPages.push(...sources.map(source => ({ state: "incomplete-section" as const, source })));
      continue;
    }
    const candidate = I9CheckInput.parse({ ocrRunId: snapshot.sourceRunId, recordId: deriveStableUuid("i9-check-person", record.assertedEid),
      asOf: request.asOf, reviewerName: request.reviewerName, roster: { rows: [] }, person: {
        name: `${lastName}, ${firstName}`, firstName, lastName, sourcePages: [...new Set(sources.map(page => page.sourcePage))],
        ...Object.fromEntries(["dob", "ssn", "hireDate"].flatMap(field => values.has(field) ? [[field, values.get(field)]] : [])),
      } });
    const previous = people.get(record.assertedEid);
    const person = previous === undefined ? candidate.person : mergePerson(previous, candidate);
    people.set(record.assertedEid, { eid: record.assertedEid, ocrRunId: previous?.ocrRunId ?? candidate.ocrRunId,
      recordId: candidate.recordId, person, sources: [...(previous?.sources ?? []), ...sources] });
  }
  heldPages.push(...review.pages.flatMap(page => {
    if (covered.has(page.sourcePage) || !["record", "manual-entry", "failed", "cancelled", "blocked"].includes(page.disposition)) return [];
    const original = review.records.find(record => record.sourcePage === page.sourcePage);
    const kind = sections.get(page.sourcePage);
    return [{ state: page.disposition === "record" ? "unresolved-identity" : "incomplete-section",
      source: { ...coordinates, recordId: original?.recordId ?? null, sourcePage: page.sourcePage,
        section: kind === "i9-section1" || kind === "i9-section2" ? kind : null } }];
  }));
}

function mergePerson(previous: Person, candidate: z.output<typeof I9CheckInput>) {
  for (const field of mergeFields) {
    const held = previous.person[field], next = candidate.person[field];
    if (held !== undefined && next !== undefined && held.toLowerCase() !== next.toLowerCase()) throw new Error("i9-check-contradictory-person-fields");
  }
  return I9CheckInput.parse({ ...candidate, person: { ...candidate.person, ...previous.person,
    ...Object.fromEntries(mergeFields.flatMap(field => previous.person[field] === undefined && candidate.person[field] !== undefined ? [[field, candidate.person[field]]] : [])),
    sourcePages: [...new Set([...previous.person.sourcePages, ...(previous.ocrRunId === candidate.ocrRunId ? candidate.person.sourcePages : [])])],
  } }).person;
}

export function i9CheckApprovedPeople({ request, selection }: ApprovedInput) {
  if (selection.state !== "ready" || selection.sources.length !== request.documents.length) throw new Error("i9-check-approved-sources-unavailable");
  const candidates = new Map<string, Person>(), documents = new Set<string>(), heldPages: HeldPage[] = [];
  for (const source of selection.sources) {
    const { review } = source, document = review.accounting.manifest.document;
    const requested = request.documents.find(entry => entry.document.id === document.id && entry.document.sha256 === document.sha256);
    if (review.formType !== "i9" || requested === undefined || documents.has(document.id) || review.accounting.readingId !== requested.readingId) {
      throw new Error("i9-check-incomplete-source-accounting");
    }
    documents.add(document.id);
    collectPeople(source, request, candidates, heldPages);
  }
  const people = [...candidates.values()].filter(person => {
    if (new Set(person.sources.map(source => source.section)).size === 2 && (person.person.useMatch || person.person.hireDate !== undefined)) return true;
    heldPages.push(...person.sources.map(source => ({ state: "incomplete-section" as const, source })));
    return false;
  });
  return I9CheckPeopleSchema.parse({ hasPeople: people.length > 0, people, heldPages });
}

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
      heldPages.push(...person.sources.map(source => ({ state: "unresolved-identity" as const, source })));
      return [];
    }
    const row = parseI9RetentionRosterRow(match.values, request.asOf);
    if (row.eid !== person.eid) throw new Error("i9-check-reference-person-mismatch");
    eligible.push(person);
    return [I9CheckInput.parse({ ocrRunId: person.ocrRunId, recordId: person.recordId, person: person.person,
      asOf: request.asOf, reviewerName: request.reviewerName, roster: { rows: [row] } })];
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
    if (outcome.output.row.recordId !== person.recordId
      || outcome.output.identity.status === "found" && outcome.output.identity.eid !== person.eid) throw new Error("i9-check-child-result-mismatch");
    if (outcome.output.identity.status === "ambiguous") {
      return { state: "refused" as const, eid: person.eid, sources: person.sources, outcome: "ambiguous" as const, runId: outcome.runId };
    }
    return { state: "verified" as const, eid: person.eid, sources: person.sources, result: outcome.output };
  });
  const verifiedCount = people.filter(person => person.state === "verified").length;
  const roster = prepared.referenceSources?.map(source => source.reference) ?? (prepared.reference === undefined ? [] : [prepared.reference]);
  return I9CheckAccountingSchema.parse({ batchKey,
    state: people.length > 0 && verifiedCount === people.length && prepared.heldPages.length === 0 ? "complete" : "partial",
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
