import type { z } from "zod";
import { I9_CHECK_REFERENCE } from "../../../../../src/models/workflows/i9-check/start.js";
import type { WorkbookLibraryService } from "../../../../../src/backend/workbooks/workbook-library-service.js";
import type { WorkbookActiveSelectionSchema } from "../../../../../src/models/dashboard/workbook-library.js";
import { CRM_DOCUMENT_ROSTER_FIELDS } from "../../../../../src/models/workflows/crm-doc-download/documents.js";
import { ONBOARDING_ROSTER_FIELDS, ONBOARDING_ROSTER_TYPE_ID } from "../../../../../src/models/workflows/onboarding/roster.js";
import { OCR_ROSTER_FIELDS, OCR_ROSTER_TYPE_ID } from "../../../../../src/models/workflows/ocr/roster.js";
import { REFERENCE_CHECK_ID } from "../../../../../src/models/processing/workbooks/reference-fields.js";
import { I9_PEOPLE } from "./scripted-workflows.js";

export type ScriptedReference = z.infer<typeof WorkbookActiveSelectionSchema>;

function rosterReferences(library: WorkbookLibraryService) {
  let referenceLibraryId: string | undefined;
  const reviewReference = (): ScriptedReference => {
    referenceLibraryId ??= library.create({ name: "Award roster.xlsx", themes: [], hasFormulas: false, sheets: [{
      id: "sheet", name: "Awards", width: 2, hidden: [], headerRow: 1,
      columnBindings: [{ id: "column-0", sourceColumn: 0, sourceHeader: "eid", fieldId: "eid", basis: "manual" },
        { id: "column-1", sourceColumn: 1, sourceHeader: "fullName", fieldId: "fullName", basis: "manual" }],
      rows: [{ id: "header", cells: [{ value: "eid" }, { value: "fullName" }] },
        { id: "row-0", cells: [{ value: "10812345" }, { value: "Fictional Different Person" }] }] }] }).libraryId;
    return { entry: 1, typeId: REFERENCE_CHECK_ID, libraryId: referenceLibraryId, sheetId: "sheet", expectedVersion: library.read(referenceLibraryId).version };
  };

  const rosterLibraries = new Map<string, string>();
  const rosterReference = (rows: readonly (readonly [string, string, string])[]): ScriptedReference => {
    const key = JSON.stringify(rows);
    let libraryId = rosterLibraries.get(key);
    if (libraryId === undefined) {
      const fields = [...CRM_DOCUMENT_ROSTER_FIELDS];
      const saved = library.create({ name: "Roster.xlsx", themes: [], hasFormulas: false, sheets: [{
        id: "sheet", name: "July 6", width: fields.length, hidden: [], headerRow: 1,
        columnBindings: fields.map((fieldId, index) => ({ id: `column-${String(index)}`, sourceColumn: index, sourceHeader: fieldId, fieldId, basis: "manual" as const })),
        rows: [{ id: "header", cells: fields.map(value => ({ value })) },
          ...rows.map(([email, first, last], index) => ({ id: `row-${String(index)}`,
            cells: fields.map(field => ({ value: field === "email" ? email : field === "firstName" ? first : field === "lastName" ? last : field === "middleName" ? "" : null })) }))] }] });
      library.putType({ id: ONBOARDING_ROSTER_TYPE_ID, name: "Onboarding roster", keyFieldId: "email", fields, defaultWorkbookId: null });
      library.operatorOperation(saved.libraryId, "type", { kind: "metadata", expectedVersion: saved.version, metadata: { typeId: ONBOARDING_ROSTER_TYPE_ID, sharePoint: null } });
      libraryId = saved.libraryId;
      rosterLibraries.set(key, libraryId);
    }
    return { entry: 1, typeId: ONBOARDING_ROSTER_TYPE_ID, libraryId, sheetId: "sheet", expectedVersion: library.read(libraryId).version };
  };

  return { reviewReference, rosterReference };
}

export function workbookReferences(library: WorkbookLibraryService) {
  let ocrRosterLibraryId: string | undefined;
  const ocrRosterReference = (): ScriptedReference => {
    if (ocrRosterLibraryId === undefined) {
      const saved = library.create({ name: "OCR roster", themes: [], hasFormulas: false, sheets: [{
        id: "people", name: "People", width: 2, hidden: [], headerRow: 1,
        columnBindings: OCR_ROSTER_FIELDS.map((fieldId, index) => ({ id: fieldId, sourceColumn: index, sourceHeader: fieldId, fieldId, basis: "manual" as const })),
        rows: [{ id: "header", cells: [{ value: "EID" }, { value: "Name" }] }] }] });
      library.putType({ id: OCR_ROSTER_TYPE_ID, name: "OCR roster", keyFieldId: "eid", fields: [...OCR_ROSTER_FIELDS], defaultWorkbookId: null });
      library.operatorOperation(saved.libraryId, "set-roster-type", { kind: "metadata", expectedVersion: saved.version, metadata: { typeId: OCR_ROSTER_TYPE_ID, sharePoint: null } });
      ocrRosterLibraryId = saved.libraryId;
    }
    return { entry: 1, typeId: OCR_ROSTER_TYPE_ID, libraryId: ocrRosterLibraryId, sheetId: "people", expectedVersion: library.read(ocrRosterLibraryId).version };
  };

  let i9LibraryId: string | undefined;
  const i9Reference = (): ScriptedReference => {
    if (i9LibraryId === undefined) {
      const columns = [...I9_CHECK_REFERENCE.fields];
      const saved = library.create({ name: "Action History", themes: [], hasFormulas: false, sheets: [{ id: "history", name: "Action History", width: columns.length, hidden: [], headerRow: 1,
        columnBindings: columns.map((fieldId, index) => ({ id: `column-${String(index)}`, sourceColumn: index, sourceHeader: fieldId, fieldId, basis: "manual" as const })),
        rows: [{ id: "header", cells: columns.map(value => ({ value })) }, ...I9_PEOPLE.map((person, index) => ({ id: `person-${String(index)}`,
          cells: [person.eid, "000012345", "2024-01-01", "TER"].map(value => ({ value })) }))] }] });
      library.putType({ id: I9_CHECK_REFERENCE.typeId, name: "Action History", keyFieldId: "eid", fields: columns, defaultWorkbookId: null });
      library.operatorOperation(saved.libraryId, "i9-reference-type", { kind: "metadata", expectedVersion: saved.version, metadata: { typeId: I9_CHECK_REFERENCE.typeId, sharePoint: null } });
      i9LibraryId = saved.libraryId;
    }
    return { entry: 1, typeId: I9_CHECK_REFERENCE.typeId, libraryId: i9LibraryId, sheetId: "history", expectedVersion: library.read(i9LibraryId).version };
  };

  const onboardingRosterReference = (rows: readonly (readonly [string, string])[]): ScriptedReference => {
    const fields = [...ONBOARDING_ROSTER_FIELDS];
    const saved = library.create({ name: "Onboarding roster.xlsx", themes: [], hasFormulas: false, sheets: [{
      id: "sheet", name: "Hires", width: fields.length, hidden: [], headerRow: 1,
      columnBindings: fields.map((fieldId, index) => ({ id: `column-${String(index)}`, sourceColumn: index, sourceHeader: fieldId, fieldId, basis: "manual" as const })),
      rows: [{ id: "header", cells: fields.map(value => ({ value })) },
        ...rows.map(([email, fullName], index) => ({ id: `row-${String(index)}`, cells: fields.map(field => ({ value: field === "email" ? email : field === "fullName" ? fullName : null })) }))] }] });
    library.putType({ id: ONBOARDING_ROSTER_TYPE_ID, name: "Onboarding roster", keyFieldId: "email", fields, defaultWorkbookId: null });
    library.operatorOperation(saved.libraryId, "type", { kind: "metadata", expectedVersion: saved.version, metadata: { typeId: ONBOARDING_ROSTER_TYPE_ID, sharePoint: null } });
    return { entry: 1, typeId: ONBOARDING_ROSTER_TYPE_ID, libraryId: saved.libraryId, sheetId: "sheet", expectedVersion: library.read(saved.libraryId).version };
  };

  return { ...rosterReferences(library), i9Reference, onboardingRosterReference, ocrRosterReference };
}
