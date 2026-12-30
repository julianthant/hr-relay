import { deriveTerminalFailureDigest, terminalEvidenceResult, type RunResultRecord } from "../../../src/models/run/result-record.js";
import type { FailureRecord } from "../../../src/models/trust/failure.js";
import { crmPdf } from "./crm-pdf.js";
import { projectStartRows, projectStartSteps, startRowWire, startStepWireControl } from "../../../src/backend/runs/start/step-selection.js";
import { restoreRerunDraft } from "../../../src/dashboard/surfaces/run-start/run-launch-draft-restore.js";
import { selectedStepKeys } from "../../../src/dashboard/surfaces/run-start/run-launch-draft-model.js";
import type { RunStartWorkflow } from "../../../src/dashboard/surfaces/run-start/run-start.js";
import type { RerunValuesSnapshot } from "../../../src/models/dashboard/rerun-values.js";
import type { AnyWorkflowDescriptor } from "../../../src/workflow-kit/workflow.js";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import JSZip from "jszip";
import { CrmPublishedDocumentsSchema } from "../../../src/models/workflows/crm-doc-download/documents.js";
import type { createWorkbookLibraryService } from "../../../src/backend/workbooks/workbook-library-service.js";
import { ONBOARDING_ROSTER_TYPE_ID } from "../../../src/models/workflows/onboarding/roster.js";
import { importWorkbook } from "../../../src/rules/spreadsheets/workbook-io.js";
import assert from "node:assert/strict";
import { RunWorkbookReferenceSchema, EditableWorkbookSchema } from "../../../src/models/dashboard/workbooks.js";
import { CrmDocumentRecordsSchema } from "../../../src/models/systems/crm/documents.js";
import { CRM_DOCUMENT_ROSTER_FIELDS } from "../../../src/models/workflows/crm-doc-download/documents.js";

export const CRM_DOCUMENT_RECORDS_FIXTURE = CrmDocumentRecordsSchema.parse({ records: [
  { subject: { kind: "eid", value: "10000001" }, identity: { recordId: "one", eid: "10000001", workEmail: "one@example.test", personalEmail: null } },
  { subject: { kind: "email", value: "two@example.test" }, identity: { recordId: "two", eid: null, workEmail: "two@example.test", personalEmail: "other@example.test" } },
] });

export function crmDocumentReferenceFixture() {
  const keys = ["one@example.test", "two@example.test", "other@example.test"];
  return RunWorkbookReferenceSchema.parse({ request: { typeId: "onboarding-roster", libraryId: "roster", sheetId: "july", expectedVersion: 2, keys, fields: [...CRM_DOCUMENT_ROSTER_FIELDS] },
    snapshot: { libraryId: "roster", version: 2, worksheets: [{ sheetId: "july", name: "July 6" }],
      type: { id: "onboarding-roster", name: "Onboarding roster", keyFieldId: "email", fields: [...CRM_DOCUMENT_ROSTER_FIELDS], defaultWorkbookId: "roster" },
      rows: keys.map((key, index) => ({ key, state: index === 2 ? "missing" : "matched", matches: index === 2 ? [] : [{
        sheetId: "july", rowId: `row-${String(index)}`, values: {
          email: key, firstName: index === 0 ? "Legal" : "Second", lastName: "Fixture", middleName: "",
          "roster.livedFirstName": null, "roster.livedLastName": null, "roster.livedMiddleName": null,
        },
      }] })),
    } });
}

export function crmDocumentWorkbookFixture(duplicate = false, splitWorksheets = true) {
  const reference = crmDocumentReferenceFixture();
  const matches = reference.snapshot.rows.flatMap(row => row.matches);
  const sheets = splitWorksheets
    ? [{ sheetId: "july", name: "July 6", matches: matches.slice(0, 1) }, { sheetId: "august", name: "August 2", matches: matches.slice(1) }]
    : [{ sheetId: "july", name: "July 6", matches }];
  return EditableWorkbookSchema.parse({ name: "Roster.xlsx", themes: [], hasFormulas: false, sheets: sheets.map(sheet => {
    const rows = sheet.matches.map(match => ({ id: match.rowId, cells: CRM_DOCUMENT_ROSTER_FIELDS.map(field => ({ value: match.values[field] })) }));
    if (duplicate && sheet.sheetId === "july" && rows[0] !== undefined) rows.push({ ...rows[0], id: "duplicate" });
    return { id: sheet.sheetId, name: sheet.name, width: CRM_DOCUMENT_ROSTER_FIELDS.length, hidden: [], headerRow: 1,
      columnBindings: CRM_DOCUMENT_ROSTER_FIELDS.map((fieldId, index) => ({ id: `column-${index}`, sourceColumn: index, sourceHeader: fieldId, fieldId, basis: "manual" })),
      rows: [{ id: "header", cells: CRM_DOCUMENT_ROSTER_FIELDS.map(value => ({ value })) }, ...rows] };
  }) });
}

async function csvLibrary(library: ReturnType<typeof createWorkbookLibraryService>, name: string, dataRows: readonly (readonly string[])[]) {
  const csv = [CRM_DOCUMENT_ROSTER_FIELDS.join(","), ...dataRows.map(row => [...row, "", "", ""].join(","))].join("\n");
  const imported = await importWorkbook(name, new TextEncoder().encode(csv).buffer);
  const sheet = imported.sheets[0];
  assert.ok(sheet);
  assert.equal(sheet.id, "csv");
  assert.deepEqual(sheet.rows.map(row => row.id), ["row-0", ...dataRows.map((_, index) => `row-${String(index + 1)}`)]);
  const saved = library.create({ ...imported, sheets: [{ ...sheet, headerRow: 1,
    columnBindings: CRM_DOCUMENT_ROSTER_FIELDS.map((fieldId, index) => ({ id: `column-${index}`, sourceColumn: index, sourceHeader: fieldId, fieldId, basis: "manual" as const })),
    rows: sheet.rows.map((row, rowIndex) => rowIndex === 0 ? row : { ...row, cells: row.cells.map((cell, index) => index >= 4 ? { value: null } : cell) }) }] });
  assert.equal(library.metadata(saved.libraryId).typeId, "general");
  return saved;
}

export async function prepareCrmWorkbooks(library: ReturnType<typeof createWorkbookLibraryService>, mode: string, ambiguous: boolean): Promise<{
  libraryId: string;
  workbookReferences: { entry: number; libraryId: string; sheetId: string; expectedVersion: number }[];
}> {
  if (mode === "split") {
    const [one, two] = crmDocumentReferenceFixture().request.keys;
    assert.ok(one && two);
    const first = await csvLibrary(library, "First.csv", [[two, "Second", "Fixture", ""], [one, "Legal", "Fixture", ""]]);
    const second = await csvLibrary(library, "Second.csv", [[one, "Other", "Fixture", ""]]);
    const reference = (id: string) => ({ entry: 1, libraryId: id, sheetId: "csv", expectedVersion: library.read(id).version });
    return { libraryId: first.libraryId, workbookReferences: [reference(first.libraryId), reference(second.libraryId)] };
  }
  const workbook = crmDocumentWorkbookFixture(ambiguous);
  const selectedSheet = workbook.sheets[0], secondSheet = workbook.sheets[1];
  assert.ok(selectedSheet && secondSheet);
  if (mode === "split-blank") {
    const first = selectedSheet.rows[1];
    assert.ok(first);
    secondSheet.rows.push(structuredClone(first));
    first.cells[1] = { value: null };
  } else {
    selectedSheet.rows.push(...structuredClone(secondSheet.rows.slice(1)));
  }
  if (ambiguous) {
    const first = selectedSheet.rows.find(row => row.id === "duplicate"), second = secondSheet.rows[1];
    assert.ok(first && second);
    first.cells[1] = { value: "Different" };
    const conflict = { ...structuredClone(second), id: "duplicate-two" };
    conflict.cells[1] = { value: "Different" };
    selectedSheet.rows.push(conflict);
  }
  if (mode === "missing") {
    const row = workbook.sheets[0]?.rows[1];
    assert.ok(row);
    row.cells[0] = { value: "missing" + String(row.cells[0]?.value) };
  }
  const saved = library.create(workbook);
  const libraryId = saved.libraryId;
  library.putType({ id: ONBOARDING_ROSTER_TYPE_ID, name: "Onboarding roster", keyFieldId: "email", fields: [...CRM_DOCUMENT_ROSTER_FIELDS], defaultWorkbookId: null });
  library.operatorOperation(libraryId, "type", { kind: "metadata", expectedVersion: saved.version, metadata: { typeId: ONBOARDING_ROSTER_TYPE_ID, sharePoint: null } });
  const workbookReferences = [{ entry: 1, libraryId, sheetId: selectedSheet.id, expectedVersion: library.read(libraryId).version }];
  if (mode === "complete" || mode === "split-blank") workbookReferences.push({ ...workbookReferences[0], sheetId: secondSheet.id });
  return { libraryId, workbookReferences };
}

export async function assertCrmArchive(value: unknown, directory: string, runId: string, splitBlank: boolean) {
  const output = CrmPublishedDocumentsSchema.parse(value);
  assert.deepEqual([output.worksheetCount, output.personCount, output.documentCount], [1, 2, 2]);
  const worksheetName = splitBlank ? "August 2" : "July 6";
  const relativePath = `${worksheetName}/${worksheetName}.zip`;
  assert.deepEqual(output.collection.files.map(file => file.relativePath), [relativePath]);
  assert.equal(output.worksheets.length, 1);
  const sheet = output.worksheets[0];
  assert.ok(sheet);
  assert.equal(sheet.relativePath, relativePath);
  assert.equal(sheet.worksheetId, splitBlank ? "august" : "july");
  assert.equal(sheet.worksheetName, worksheetName);
  if (splitBlank) assert.deepEqual(sheet.people.map(person => person.rowId), ["row-0", "row-1"]);
  assert.deepEqual(sheet.people.map(person => ({ identity: person.identity, folderName: person.folderName, documentCount: person.documentCount })),
    CRM_DOCUMENT_RECORDS_FIXTURE.records.map((person, index) => ({ identity: person.identity,
      folderName: `Fixture, ${index === 0 ? "Legal" : "Second"} EID`, documentCount: 1 })));
  const archiveBytes = readFileSync(join(directory, runId, sheet.relativePath));
  assert.equal(archiveBytes.byteLength, sheet.artifact.bytes);
  const zip = await JSZip.loadAsync(archiveBytes);
  const names = ["Fixture, Legal EID/Signed Offer Letter.pdf", "Fixture, Second EID/Signed Offer Letter.pdf"];
  assert.deepEqual(Object.keys(zip.files), names);
  for (const [index, name] of names.entries()) {
    const document = zip.file(name);
    assert.ok(document);
    const bytes = await document.async("nodebuffer");
    assert.deepEqual(bytes, crmPdf(`worksheet person ${String(index + 1)}`));
  }
  const otherWorksheet = splitBlank ? "July 6" : "August 2";
  assert.equal(existsSync(join(directory, runId, otherWorksheet, `${otherWorksheet}.zip`)), false);
}

export function assertCrmFailure(state: string, terminal: RunResultRecord | undefined, failure: FailureRecord | undefined) {
  assert.equal(state, "failed");
  assert.ok(terminal && failure);
  const evidence = terminalEvidenceResult(terminal);
  assert.ok(evidence?.kind === "failed-evidence");
  assert.equal(evidence.failureDigest, deriveTerminalFailureDigest(failure));
}

export function crmRerunInput(descriptor: AnyWorkflowDescriptor, snapshot: RerunValuesSnapshot, libraryId: string) {
  const surface = descriptor.surfaces.inputRun;
  assert.ok(surface && descriptor.workbookReference);
  const workflow: RunStartWorkflow = {
    workflowId: descriptor.id, version: descriptor.version, label: descriptor.label, categoryId: descriptor.category, role: { kind: "composition" },
    icon: descriptor.icon, enqueue: descriptor.enqueue, requiredWorkbookFields: descriptor.requiredWorkbookFields, workbookReference: descriptor.workbookReference,
    inputRun: { state: "present", surface }, rows: projectStartRows(descriptor).map(startRowWire),
    steps: projectStartSteps(descriptor).map(step => ({ ...step, control: startStepWireControl(step.control) })),
  };
  const draft = restoreRerunDraft(snapshot, workflow);
  assert.deepEqual(draft.referenceSelections, { [ONBOARDING_ROSTER_TYPE_ID]: { libraryId, sheetIds: ["july"] } });
  assert.deepEqual(draft.manualRows, []);
  assert.deepEqual(draft.copiedOmissions, {});
  const keys = selectedStepKeys(draft, workflow);
  assert.deepEqual(keys, descriptor.timeline.map(step => step.key));
  return { people: draft.text, selectedStepKeys: [...keys] };
}

export function crmStepOmissions(mode: string, rerun: boolean) {
  return mode === "manual-search" || mode === "manual-partial" && !rerun
    ? [{ step: "search-records", facts: { records: "one | 10000001 | one@example.test | ; two | | two@example.test | other@example.test" } }]
    : mode === "manual-package" ? [{ step: "package-worksheets", facts: {} }]
      : mode === "manual-reference" ? [
        { step: "reference", facts: { worksheetRows: "July 6, rows 2 and 3" } },
        { step: "read-idocs", facts: { pdfFileNames: "Signed Offer Letter.pdf" } },
        { step: "package-worksheets", facts: {} },
      ] : undefined;
}
