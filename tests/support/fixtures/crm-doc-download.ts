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

export async function prepareCrmWorkbooks(library: ReturnType<typeof createWorkbookLibraryService>, mode: string, ambiguous: boolean) {
  let libraryId: string, workbookReferences: { entry: number; libraryId: string; sheetId: string; expectedVersion: number }[];
  if (mode === "split") {
    const headers = [...CRM_DOCUMENT_ROSTER_FIELDS];
    const csvLibrary = async (name: string, dataRows: readonly (readonly string[])[]) => {
      const csv = [headers.join(","), ...dataRows.map(row => [...row, "", "", ""].join(","))].join("\n");
      const imported = await importWorkbook(name, new TextEncoder().encode(csv).buffer);
      const sheet = imported.sheets[0];
      assert.ok(sheet);
      assert.equal(sheet.id, "csv");
      assert.deepEqual(sheet.rows.map(row => row.id), ["row-0", ...dataRows.map((_, index) => `row-${String(index + 1)}`)]);
      const saved = library.create({ ...imported, sheets: [{ ...sheet, headerRow: 1,
        columnBindings: headers.map((fieldId, index) => ({ id: `column-${index}`, sourceColumn: index, sourceHeader: fieldId, fieldId, basis: "manual" as const })),
        rows: sheet.rows.map((row, rowIndex) => rowIndex === 0 ? row : { ...row, cells: row.cells.map((cell, index) => index >= 4 ? { value: null } : cell) }) }] });
      assert.equal(library.metadata(saved.libraryId).typeId, "general");
      return saved;
    };
    const [one, two] = crmDocumentReferenceFixture().request.keys;
    assert.ok(one && two);
    const first = await csvLibrary("First.csv", [[two, "Second", "Fixture", ""], [one, "Legal", "Fixture", ""]]);
    const second = await csvLibrary("Second.csv", [[one, "Other", "Fixture", ""]]);
    const reference = (id: string) => ({ entry: 1, libraryId: id, sheetId: "csv", expectedVersion: library.read(id).version });
    libraryId = first.libraryId;
    workbookReferences = [reference(first.libraryId), reference(second.libraryId)];
  } else {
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
    libraryId = saved.libraryId;
    library.putType({ id: ONBOARDING_ROSTER_TYPE_ID, name: "Onboarding roster", keyFieldId: "email", fields: [...CRM_DOCUMENT_ROSTER_FIELDS], defaultWorkbookId: null });
    library.operatorOperation(libraryId, "type", { kind: "metadata", expectedVersion: saved.version, metadata: { typeId: ONBOARDING_ROSTER_TYPE_ID, sharePoint: null } });
    workbookReferences = [{ entry: 1, libraryId, sheetId: selectedSheet.id, expectedVersion: library.read(libraryId).version }];
    if (mode === "complete" || mode === "split-blank") workbookReferences.push({ ...workbookReferences[0], sheetId: secondSheet.id });
  }
  return { libraryId, workbookReferences };
}
