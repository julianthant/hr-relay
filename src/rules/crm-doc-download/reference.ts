import { CatalogedError } from "../../models/failures/cataloged-error.js";
import type { CrmSourceRowsSchema } from "../../models/workflows/crm-doc-download/input.js";
import { sha256Hex } from "../validation/sha256.js";
import type { z } from "zod";
import { RunWorkbookReferenceSchema } from "../../models/dashboard/workbooks.js";
import { CrmDocumentSearchSchema, CrmDocumentRecordsSchema, CrmDownloadedPeopleSchema } from "../../models/systems/crm/documents.js";
import { CRM_DOCUMENT_ROSTER_FIELDS, CrmWorksheetPersonSchema } from "../../models/workflows/crm-doc-download/documents.js";
import { type CrmDocumentRowCapturedCandidateSchema, CrmDocumentRowsSchema, CrmDocumentRowChoiceSchema } from "../../models/workflows/crm-doc-download/read-document-rows.js";
import { ONBOARDING_ROSTER_TYPE_ID } from "../../models/workflows/onboarding/roster.js";
import { FingerprintSchema } from "../identity/ids.js";
import { resolveWorksheetRows } from "../spreadsheets/reference-rows.js";
import { canonicalJsonStringify } from "../validation/canonical-json.js";
import { matchesCrmDocumentSubject } from "./documents.js";

type Records = z.output<typeof CrmDocumentRecordsSchema>;
type Reference = z.output<typeof RunWorkbookReferenceSchema>;
type CapturedRow = z.output<typeof CrmDocumentRowCapturedCandidateSchema>["row"];
type Candidate = Readonly<{ key: string; referenceDigest: string; row: CapturedRow }>;
type Source = Readonly<{ referenceDigest: string; reference: Reference }>;

function emails(record: Records["records"][number]): string[] {
  if (!matchesCrmDocumentSubject(record.subject, record.identity)) throw new Error("CRM reference identity is unverified");
  const keys = [...new Set([record.identity.workEmail, record.identity.personalEmail]
    .flatMap(value => value === null ? [] : [value.toLowerCase()]))];
  if (keys.length === 0) throw new Error("CRM reference identity has no verified email");
  return keys;
}

export function crmDocumentReferenceKeys(value: z.input<typeof CrmDocumentSearchSchema>): string[] {
  if (value.problems !== undefined) throw new CatalogedError("CRM_DOCUMENT_SOURCE_UNAVAILABLE", { disposition: "failed", retryable: true, wireText: "catalog" });
  const records = CrmDocumentRecordsSchema.parse(value).records;
  return [...new Set(records.flatMap(emails))];
}

type Matches = Map<string, { candidate: Candidate; values: Reference["snapshot"]["rows"][number]["matches"][number]["values"] }>;

function collectMatches(source: Source & { referenceDigest: CapturedRow["referenceDigest"] }, key: string, candidates: Matches) {
  const { snapshot } = source.reference;
  const retained = snapshot.rows.find(row => row.key === key);
  if (retained === undefined) throw new Error("CRM document reference key is missing");
  for (const match of retained.matches) {
    const worksheet = snapshot.worksheets.find(sheet => sheet.sheetId === match.sheetId);
    if (worksheet === undefined || typeof match.values.email !== "string" || match.values.email.toLowerCase() !== key) {
      throw new Error("CRM document reference row membership is invalid");
    }
    const values = match.values;
    const row: CapturedRow = {
      referenceDigest: source.referenceDigest, worksheetId: match.sheetId, worksheetName: worksheet.name, rowId: match.rowId,
      names: {
        legalName: { firstName: values.firstName ?? null, lastName: values.lastName ?? null, middleName: values.middleName ?? null },
        livedName: CRM_DOCUMENT_ROSTER_FIELDS.slice(4).every(field => values[field] === null) ? null : {
          firstName: values["roster.livedFirstName"] ?? null, lastName: values["roster.livedLastName"] ?? null,
          middleName: values["roster.livedMiddleName"] ?? null,
        },
      },
    };
    const membership = JSON.stringify([source.referenceDigest, row.worksheetId, row.rowId]);
    if (candidates.has(membership)) throw new Error("CRM document reference repeats a worksheet row");
    candidates.set(membership, { candidate: { key, referenceDigest: source.referenceDigest, row }, values });
  }
}

type Bindings = z.input<typeof CrmSourceRowsSchema>;
type Selected = z.output<typeof CrmWorksheetPersonSchema>["reference"];

function bindingOf(record: Records["records"][number], key: string, row: Selected, libraryId: string) {
  const { worksheetId, worksheetName, rowId, names } = row;
  return { subject: sha256Hex(canonicalJsonStringify(record.subject)), identity: sha256Hex(canonicalJsonStringify(record.identity)),
    key: sha256Hex(key), binding: sha256Hex(canonicalJsonStringify({ libraryId, worksheetId, worksheetName, rowId, names })) };
}

export function crmRowBindings(rows: z.output<typeof CrmDocumentRowsSchema>, libraries: ReadonlyMap<string, string>): Bindings {
  return rows.people.map(person => {
    if (person.resolution.state !== "resolved") throw new Error("CRM source row is unresolved");
    const { key, row, referenceDigest } = person.resolution.selected;
    const library = libraries.get(referenceDigest);
    if (library === undefined) throw new Error("CRM source workbook is missing");
    return bindingOf(person, key, row, library);
  });
}

function needsChoice(prior: Bindings, next: Bindings[number]) {
  return !prior.some(row => canonicalJsonStringify(row) === canonicalJsonStringify(next))
    || prior.some(row => row.subject !== next.subject && (row.key === next.key || row.binding === next.binding || row.identity === next.identity));
}

export function resolveCrmDocumentRows(value: z.input<typeof CrmDocumentRecordsSchema>, sourcesValue: readonly Source[], prior?: Bindings) {
  const records = CrmDocumentRecordsSchema.parse(value).records;
  const sources = sourcesValue.map(source => ({
    referenceDigest: FingerprintSchema.parse(source.referenceDigest),
    reference: RunWorkbookReferenceSchema.parse(source.reference),
  }));
  const keys = crmDocumentReferenceKeys({ records });
  if (sources.length === 0 || new Set(sources.map(source => source.referenceDigest)).size !== sources.length) {
    throw new Error("CRM document reference does not retain the exact requested keys and fields");
  }
  for (const source of sources) {
    const { request, snapshot } = source.reference;
    if (request.typeId !== ONBOARDING_ROSTER_TYPE_ID || snapshot.type.keyFieldId !== "email"
      || request.keys.length !== keys.length || request.keys.some((key, index) => key !== keys[index])
      || request.fields.length !== CRM_DOCUMENT_ROSTER_FIELDS.length
      || CRM_DOCUMENT_ROSTER_FIELDS.some(field => !request.fields.includes(field) || !snapshot.type.fields.includes(field))) {
      throw new Error("CRM document reference does not retain the exact requested keys and fields");
    }
  }
  return records.map(record => {
    const candidates: Matches = new Map();
    for (const source of sources) {
      for (const key of emails(record)) collectMatches(source, key, candidates);
    }
    const matches = [...candidates.values()];
    const resolved = resolveWorksheetRows(matches, ({ candidate, values }) => ({ key: candidate.key, values }));
    if (prior && resolved.state === "resolved") {
      const { key, row, referenceDigest } = resolved.row.candidate;
      const source = sources.find(entry => entry.referenceDigest === referenceDigest);
      if (!source) throw new Error("CRM selected workbook is missing");
      const next = bindingOf(record, key, CrmWorksheetPersonSchema.shape.reference.parse(row), source.reference.snapshot.libraryId);
      if (needsChoice(prior, next)) return { ...record, resolution: {
        state: "resolve-required" as const, reason: "row-ambiguous" as const, changed: true as const, candidates: matches.map(({ candidate }) => candidate),
      } };
    }
    const resolution = resolved.state === "resolved"
      ? { state: "resolved" as const, selected: { ...resolved.row.candidate, row: CrmWorksheetPersonSchema.shape.reference.parse(resolved.row.candidate.row) } }
      : { state: "resolve-required" as const, reason: resolved.state === "missing" ? "row-missing" as const : "row-ambiguous" as const,
        candidates: matches.map(({ candidate }) => candidate) };
    return { ...record, resolution };
  });
}

export function sharedCrmRows(selected: z.output<typeof CrmDocumentRowsSchema>) {
  const counts = new Map<string, number>();
  const keys = selected.people.map(({ resolution }) => {
    if (resolution.state !== "resolved") throw new Error("CRM document row is unresolved");
    const { referenceDigest, row } = resolution.selected;
    const key = JSON.stringify([referenceDigest, row.worksheetId, row.rowId]);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    return key;
  });
  return selected.people.flatMap(({ subject }, index) => counts.get(keys[index]) === 1 ? [] : [{ subject, problem: "shared" as const }]);
}

export function bindCrmWorksheetPeople(downloadedValue: z.input<typeof CrmDownloadedPeopleSchema>,
  rowsValue: z.input<typeof CrmDocumentRowsSchema>, choiceValue?: z.input<typeof CrmDocumentRowChoiceSchema>) {
  const downloaded = CrmDownloadedPeopleSchema.parse(downloadedValue), rows = CrmDocumentRowsSchema.parse(rowsValue);
  const selected = rows.state === "resolved" ? rows : CrmDocumentRowChoiceSchema.parse(choiceValue);
  if (selected.referenceDigest !== rows.referenceDigest || selected.people.length !== rows.people.length
    || downloaded.people.length !== rows.people.length) throw new Error("CRM document row choices changed the retained batch");
  if (sharedCrmRows(selected).length) throw new Error("CRM document collection repeats a reference row");
  return rows.people.flatMap((person, index) => {
    const selection = selected.people[index], documents = downloaded.people[index];
    if (selection === undefined || documents === undefined || selection.resolution.state !== "resolved"
      || canonicalJsonStringify({ subject: selection.subject, identity: selection.identity }) !== canonicalJsonStringify({ subject: person.subject, identity: person.identity })
      || canonicalJsonStringify({ subject: documents.subject, identity: documents.identity }) !== canonicalJsonStringify({ subject: person.subject, identity: person.identity })) {
      throw new Error("CRM document row choices changed the verified identity");
    }
    const candidates = person.resolution.state === "resolved" ? [person.resolution.selected] : person.resolution.candidates;
    const candidate = selection.resolution.selected;
    if (!candidates.some(value => canonicalJsonStringify(value) === canonicalJsonStringify(candidate))) {
      throw new Error("CRM document row choice is outside the retained membership");
    }
    if ("problem" in documents) return [];
    return CrmWorksheetPersonSchema.parse({ identity: person.identity,
      reference: { ...candidate.row, referenceDigest: candidate.referenceDigest }, documents: documents.documents });
  });
}
