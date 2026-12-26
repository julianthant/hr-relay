import { REFERENCE_CHECK_ID } from "../../../../src/models/processing/workbooks/reference-fields.js";
import { EmergencyContactInputSchema } from "../../../../src/models/workflows/emergency-contact/input.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { OcrInputSchema } from "../../../../src/models/workflows/ocr/input.js";
import { OcrApprovalReferenceSchema } from "../../../../src/models/workflows/ocr/result.js";
import { OcrApprovedSnapshotSchema, ocrReviewDigest, ocrSnapshotDigest } from "../../../../src/models/ocr/review.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { bindCanonicalManualOcrReading, bindManualOcrPageReading } from "../../../../src/models/workflows/ocr/page-accounting.js";
import { buildOcrSourceManifest, ocrPageInputs } from "../../../../src/models/workflows/ocr/source-manifest.js";
import { submittedPage, READING_ID } from "../../fixtures/ocr/source-pages.js";
import { ocrForm, type OcrFormType } from "../../../../src/models/ocr/form-registry.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { OcrPageWorkflowInputSchema } from "../../../../src/models/workflows/ocr-page/input.js";
import { i9PageSubmission } from "../../fixtures/i9-check-start.js";

import type { Review } from "./ocr-review-runtime.js";

export function adoptedReview({ database, root, ocrRoot, rendered }: Review) {
  const parentRun = database.authority.runs.listByWorkflow(root.descriptor.id)[0];
  assert.ok(parentRun);
  const run = root === ocrRoot ? parentRun : database.authority.runs.listChildren(parentRun.envelope.runId).find(child => child.envelope.workflow === "ocr");
  assert.ok(run);
  const pageRuns: typeof parentRun[] = [];
  const walkPages = (runId: string) => {
    for (const child of database.authority.runs.listChildren(runId)) {
      if (child.envelope.workflow === "ocr-page") pageRuns.push(child);
      walkPages(child.envelope.runId);
    }
  };
  walkPages(run.envelope.runId);
  const readings = pageRuns.flatMap(pageRun => {
    const parsed = OcrPageWorkflowInputSchema.parse(pageRun.input.parsed.value);
    if (parsed.reading.kind !== "manual") return [];
    const reading = bindCanonicalManualOcrReading(parsed.page, parsed.reading.actorId, parsed.reading.extraction);
    const corrected = reading.extraction.record; assert.ok(corrected);
    return [{ reading, corrected }];
  }).sort((left, right) => left.reading.input.sourcePage - right.reading.input.sourcePage);
  const first = readings[0]; assert.ok(first);
  const { reading, corrected } = first;
  rendered.value = { pageCount: readings.length, pages: readings.map(({ reading }) => ({ sourcePage: reading.input.sourcePage, image: reading.input.image })) };
  const pageBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGvwAAAAASUVORK5CYII=", "base64");
  const result: Awaited<ReturnType<Review["canonical"]["execute"]>> = { run: database.authority.runs.get(parentRun.envelope.runId), outcomes: [] };
  return { run, parentRun, result, readings, reading, corrected, pageBytes, worksheetContinuation: undefined };
}

function originalSubmission(page: ReturnType<typeof ocrPageInputs>[number], index: number,
  formType: OcrFormType, options: Review["options"]) {
  const facts = options.reviewedPages?.[index];
  return options.signerLookup === undefined ? submittedPage(page, facts?.employeeName ?? options.lookupNames?.[index] ?? "Example, Avery", options.record === true && (options.recordPages === undefined || options.recordPages.includes(page.sourcePage)) ? ocrForm(formType).pageKinds[0] : "blank")
      : i9PageSubmission(page, { eid: "10800000", firstName: options.signerLookup.firstNames[index], kind: "i9-section1" });
}

function manualReadings(manifest: ReturnType<typeof buildOcrSourceManifest>, formType: OcrFormType,
  { options, actorId }: Review) {
  const readings = ocrPageInputs(manifest, READING_ID, formType).map((page, index) => {
    const facts = options.reviewedPages?.[index];
    const original = originalSubmission(page, index, formType, options);
    const valid = { ...original, source: { kind: "operator" as const, actorId },
      record: original.record === null ? null : { answers: { ...original.record.answers,
        ...(facts === undefined ? {} : { "contact.name": { state: "read" as const, raw: facts.contactName, confidence: 0.9 } }),
        ...(options.employeeIds?.[index] == null ? {} : { "employee.employeeId": { state: "read" as const, raw: options.employeeIds[index], confidence: 0.9 } }) } } };
    const corrected = { ...valid, record: valid.record === null ? null : { answers: { ...valid.record.answers,
      ...(facts === undefined ? {} : { "contact.name": { state: "read" as const, raw: facts.correctedContactName, confidence: 1 } }) } } };
    return { reading: bindManualOcrPageReading(page, actorId, { ...valid,
      record: valid.record === null ? null : { answers: { ...valid.record.answers,
        ...(facts === undefined && options.lookupNames === undefined && options.signerLookup === undefined ? { "employee.name": { state: "absent" as const, reason: "blank" as const } } : {}) } } }),
      corrected: bindManualOcrPageReading(page, actorId, corrected).extraction.record };

  });
  return readings;
}

async function uploadReview(context: Review) {
  const { sources, options, artifacts, rendered, actorId } = context;
  const upload = await sources.upload({ actorId: "local-operator", fileName: "source.pdf", mediaType: "application/pdf",
    bytes: options.documentBytes ?? new TextEncoder().encode("%PDF-1.7\nSynthetic renderer fixture\n%%EOF") });
  const pageBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGvwAAAAASUVORK5CYII=", "base64");
  const image = await artifacts.put(new Uint8Array(pageBytes), { mediaType: "image/png" });
  rendered.value = { pageCount: options.pageCount ?? 1, pages: Array.from({ length: options.pageCount ?? 1 }, (_, index) => ({ sourcePage: index + 1, image })) };
  const manifest = buildOcrSourceManifest(upload.artifact, rendered.value);
  if (options.lookupNames !== undefined) { assert.equal(options.lookupNames.length, manifest.pageCount); assert.equal(options.record, true); }
  const formType = options.signerLookup === undefined ? options.formType ?? "emergency-contact" : "i9";
  if (options.signerLookup !== undefined) {
    assert.equal(options.record, true);
    assert.equal(options.signerLookup.firstNames.length, manifest.pages.length);
    if (options.signerLookup.failOnce !== undefined) assert.ok(options.signerLookup.firstNames.includes(options.signerLookup.failOnce));
  }
  const readings = manualReadings(manifest, formType, context);
  const first = readings[0]; assert.ok(first);
  const { reading, corrected } = first;
  const request = OcrInputSchema.parse({ document: upload.artifact, readingId: READING_ID,
    formType, roster: null, approval: options.release === true ? "release" : "review-only",
    ...(options.extractWithOcr === undefined ? {} : { extractWithOcr: options.extractWithOcr }),
    reading: options.extractWithOcr === false || options.ocrProviderAvailable !== undefined ? { kind: "subscription" }
      : { kind: "manual", actorId, assertions: readings.map(({ reading }) => ({ sourcePage: reading.input.sourcePage, extraction: reading.extraction })) } });
  return { readings, reading, corrected, request, manifest, pageBytes };
}

export async function startReview(context: Review) {
  const { options, roster, workbooks, root, coordinator, canonical } = context;
  const uploaded = await uploadReview(context);
  const { request } = uploaded;
  assert.ok(roster);
  const workbookReferences = options.retainedProducer === true || root.descriptor.workbookReference?.id !== "ocr-roster" ? undefined : [...roster.workbook.sheets.map(({ id: sheetId }) => ({ entry: 1, libraryId: roster.libraryId,
          sheetId, expectedVersion: workbooks.read(roster.libraryId).version })), ...(options.checks ?? []).map(check => {
            const extra = workbooks.create({ name: check.name, themes: [], hasFormulas: false, sheets: [{ id: "sheet", name: check.sheet, width: check.fields.length, hidden: [], headerRow: 1,
              columnBindings: check.fields.map((fieldId, index) => ({ id: `check-${String(index)}`, sourceColumn: index, sourceHeader: fieldId, fieldId, basis: "manual" as const })),
              rows: [{ id: "header", cells: check.fields.map(value => ({ value })) }, ...check.rows.map((cells, index) => ({ id: `row-${String(index)}`, cells: cells.map(value => ({ value })) }))] }] });
            return { entry: 1, typeId: REFERENCE_CHECK_ID, libraryId: extra.libraryId, sheetId: "sheet", expectedVersion: workbooks.read(extra.libraryId).version };
          })];
  const submission = root.descriptor.id === "onbase-import" || root.descriptor.id === "onbase-import-members"
    ? { document: request.document, readingId: request.readingId, roster: request.roster, reading: request.reading,
      ...(options.fileName === undefined ? {} : { fileName: options.fileName }) }
    : root.descriptor.id === "oath-upload" ? { document: request.document, fileName: "source.pdf", readingId: request.readingId,
    roster: request.roster, reading: request.reading } : coordinator === undefined ? request : EmergencyContactInputSchema.parse({
    document: request.document, ...(options.fileName === undefined ? {} : { fileName: options.fileName }), readingId: request.readingId, roster: request.roster, reading: request.reading,
    ...(options.extractWithOcr === undefined ? {} : { extractWithOcr: options.extractWithOcr }), onbaseFiling: options.onbaseFiling ?? "file" });
  const parentRun = canonical.start(root.descriptor, submission, { dryRun: options.dryRun ?? false,
    ...(workbookReferences === undefined ? {} : { workbookReferences }), ...options.startSteps });
  return { ...uploaded, parentRun, workbookReferences };
}

type Readings = Awaited<ReturnType<typeof uploadReview>>["readings"];

export function reviewCommands({ database, clock, root }: Pick<Review, "database" | "clock" | "root">, run: RunRecord, readings: Readings) {
  const command = (type: "correct-ocr-record" | "discard-ocr-record" | "restore-ocr-record", expectedRevision: number, recordIndex = 0) => {
    const review = database.authority.ocrReviews.latest(run.envelope.runId); assert.ok(review);
    const record = review.records[recordIndex], correctedRecord = readings[recordIndex]?.corrected; assert.ok(record && correctedRecord);
    return { commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard",
      family: "ocr-review" as const, type, target: { runId: run.envelope.runId, expectedRevision },
      payload: type === "correct-ocr-record" ? { recordId: record.recordId, fields: correctedRecord, assertedEid: "10800000",
        ...(root.descriptor.id === "emergency-contact" ? { contactAddress: { kind: "explicit" as const,
          fields: { address1: null, address2: null, city: null, state: null, postalCode: null, country: "United States" } } } : {}) } : { recordId: record.recordId } };
  };
  const approval = (selectedRecordIds?: readonly string[]) => {
    const review = database.authority.ocrReviews.latest(run.envelope.runId); assert.ok(review);
    const current = database.authority.runs.get(run.envelope.runId); assert.ok(current);
    const commandId = randomUUID();
    const snapshot = OcrApprovedSnapshotSchema.parse({ snapshotId: commandId, sourceRunId: current.envelope.runId,
      revision: review.revision, reviewDigest: ocrReviewDigest(review), selectedRecordIds: selectedRecordIds ?? review.records.map(record => record.recordId),
      records: selectedRecordIds === undefined ? review.records : selectedRecordIds.map(id => review.records.find(record => record.recordId === id)),
      approvedBy: "local-operator", approvedAt: clock.now().toISOString() });
    return { commandId, requestedAt: clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard",
      family: "gate", type: "resolve-gate", target: { runId: current.envelope.runId, gateId: "approve-records", expectedVersion: current.version },
      payload: { result: { schemaHash: deriveSchemaHash(OcrApprovalReferenceSchema, "output"), value: {
        snapshotId: commandId, sourceRunId: current.envelope.runId, revision: review.revision, digest: ocrSnapshotDigest(snapshot),
      } }, ocrApproval: { expectedRevision: review.revision, reviewDigest: ocrReviewDigest(review), selectedRecordIds: snapshot.selectedRecordIds } } };
  };
  return { command, approval };
}
