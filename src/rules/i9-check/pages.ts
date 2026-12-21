import type { z } from "zod";
import { I9CheckInput } from "../../models/workflows/i9-check/input.js";
import { I9CheckPeopleSchema } from "../../models/workflows/i9-check/batch.js";
import type { ReadI9CheckPeople } from "../../models/workflows/i9-check-start/read-people.js";
import type { OcrPageKind } from "../../models/ocr/form-registry.js";
import { ocrExtractionItemId } from "../../models/workflows/ocr/page-accounting.js";
import { ocrExtractionId, ocrPageInputs, type OcrPageInput } from "../../models/workflows/ocr/source-manifest.js";
import { deriveStableUuid } from "../identity/stable-uuid.js";

type Person = z.output<typeof I9CheckPeopleSchema>["people"][number];
type PageSource = Person["sources"][number];
type HeldPage = z.output<typeof I9CheckPeopleSchema>["heldPages"][number];
type ApprovedInput = z.output<typeof ReadI9CheckPeople.input>;
type ApprovedSource = Extract<ApprovedInput["selection"], { state: "ready" }>["sources"][number];
const mergeFields = ["firstName", "lastName", "dob", "ssn", "hireDate"] as const;

function i9Section(kind: OcrPageKind | null) {
  return kind === "i9-section1" || kind === "i9-section2" ? kind : null;
}

function validatePageChild(page: OcrPageInput, child: PageSource["child"], disposition: PageSource["disposition"]) {
  if (child === null) return;
  if (child.itemId !== ocrExtractionItemId(page) || (child.state === "done"
    ? child.extractionId !== ocrExtractionId(page)
    : disposition !== "missing" && child.state !== disposition)) {
    throw new Error("i9-check-page-child-mismatch");
  }
}

function originalPages({ review, snapshot }: ApprovedSource) {
  const { accounting, grouping } = review, { document } = accounting.manifest;
  const requests = ocrPageInputs(accounting.manifest, accounting.readingId, review.formType);
  if (review.pages.length > requests.length || accounting.outcomes.length > requests.length
    || review.pages.some((page, index) => page.sourcePage !== requests[index].sourcePage)
    || review.sourceRunId !== undefined && review.sourceRunId !== snapshot.sourceRunId) {
    throw new Error("i9-check-incomplete-source-accounting");
  }
  const kinds = new Map([...grouping.subjects.flatMap(subject => subject.pages), ...grouping.dataless, ...grouping.otherForms]
    .map(page => [page.sourcePage, page.pageKind]));
  const records = new Map(review.records.map(record => [record.sourcePage, record]));
  return new Map(requests.map((page, index) => {
    const child = accounting.outcomes[index] ?? null, disposition = review.pages[index]?.disposition ?? "missing";
    validatePageChild(page, child, disposition);
    const record = records.get(page.sourcePage);
    const pageKind = child?.state === "done" ? kinds.get(page.sourcePage) ?? null : null;
    const source: PageSource = {
      documentId: document.id, documentSha256: document.sha256, ocrRunId: snapshot.sourceRunId, snapshotId: snapshot.snapshotId,
      readingId: accounting.readingId, revision: snapshot.revision, reviewDigest: snapshot.reviewDigest,
      recordId: record?.recordId ?? null, sourcePage: page.sourcePage, section: i9Section(pageKind), pageKind,
      disposition: child === null && disposition !== "manual-entry" ? "missing" : disposition, child,
    };
    return [page.sourcePage, source] as const;
  }));
}

function approvedPages(record: ApprovedSource["snapshot"]["records"][number], pages: Map<number, PageSource>) {
  if (record.provenance === undefined) {
    const original = [...pages.values()].find(page => page.recordId === record.recordId);
    if (original === undefined) throw new Error("ocr-review-record-source-missing");
    return [original];
  }
  return record.provenance.pages.map(({ sourcePage, pageKind }) => {
    const source = pages.get(sourcePage), approvedSection = i9Section(pageKind);
    if (source === undefined || approvedSection === null || source.section !== null && source.section !== approvedSection) {
      throw new Error("i9-check-source-section-mismatch");
    }
    return { ...source, recordId: record.recordId, approvedSection,
      ...(source.recordId === null ? {} : { originalRecordId: source.recordId }) };
  });
}

function pageState({ disposition }: PageSource): HeldPage["state"] {
  switch (disposition) {
    case "record": return "unresolved-identity";
    case "manual-entry": return "incomplete-section";
    case "blank": case "boilerplate": case "unrelated": case "wrong-form": return "ignored";
    default: return disposition;
  }
}

function collectPeople(source: ApprovedSource, request: ApprovedInput["request"],
  batch: { candidates: Map<string, Person>; heldPages: HeldPage[] }) {
  const pages = originalPages(source), covered = new Set<number>();
  for (const record of source.snapshot.records) {
    const sources = approvedPages(record, pages);
    for (const page of sources) {
      if (covered.has(page.sourcePage)) throw new Error("i9-check-duplicate-source-page");
      covered.add(page.sourcePage);
    }
    const values = new Map(record.fields.answers.flatMap(answer => answer.state === "read" && typeof answer.value === "string"
      ? [[answer.path === "dateOfBirth" ? "dob" : answer.path, answer.value] as const] : []));
    const firstName = values.get("firstName"), lastName = values.get("lastName");
    if (record.assertedEid === null) throw new Error("i9-check-approved-record-unavailable");
    if (firstName === undefined || lastName === undefined || sources.some(page => page.disposition === "missing" || (page.approvedSection ?? page.section) === null)) {
      batch.heldPages.push(...sources.map(source => ({ state: source.disposition === "missing" ? "missing" as const : "incomplete-section" as const, source })));
      continue;
    }
    const candidate = I9CheckInput.parse({ ocrRunId: source.snapshot.sourceRunId, recordId: deriveStableUuid("i9-check-person", record.assertedEid),
      asOf: request.asOf, reviewerName: request.reviewerName, roster: { rows: [] }, person: {
        name: `${lastName}, ${firstName}`, firstName, lastName, sourcePages: sources.map(page => page.sourcePage),
        ...Object.fromEntries(["dob", "ssn", "hireDate"].flatMap(field => values.has(field) ? [[field, values.get(field)]] : [])),
      } });
    const previous = batch.candidates.get(record.assertedEid);
    const person = previous === undefined ? candidate.person : mergePerson(previous, candidate);
    batch.candidates.set(record.assertedEid, { eid: record.assertedEid, ocrRunId: previous?.ocrRunId ?? candidate.ocrRunId,
      recordId: candidate.recordId, person, sources: [...(previous?.sources ?? []), ...sources] });
  }
  for (const source of pages.values()) {
    if (!covered.has(source.sourcePage)) batch.heldPages.push({ state: pageState(source), source });
  }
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
    collectPeople(source, request, { candidates, heldPages });
  }
  const people = [...candidates.values()].filter(person => {
    if (new Set(person.sources.map(source => source.approvedSection ?? source.section)).size === 2 && (person.person.useMatch || person.person.hireDate !== undefined)) return true;
    heldPages.push(...person.sources.map(source => ({ state: "incomplete-section" as const, source })));
    return false;
  });
  return I9CheckPeopleSchema.parse({ hasPeople: people.length > 0, people, heldPages });
}
