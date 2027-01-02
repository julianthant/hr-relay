import { createDeterministicCrmOnboardingDriver } from "../../../src/backend/systems/crm/driver/fake.js";
import { EidSchema } from "../../../src/rules/identity/ids.js";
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

export function crmJourneyDriver() {
  const eid = EidSchema.parse("10000001");
  return createDeterministicCrmOnboardingDriver({
    record: { state: "absent", queriedEid: eid, reason: "unused" },
    dates: { state: "no-confident-record", emplId: eid, employmentDate: null, oathDate: null, reason: "unused" },
    documents: CRM_DOCUMENT_RECORDS_FIXTURE.records.map(({ identity }, index) => ({
      identity: { ...identity, eid: EidSchema.parse(index === 0 ? "10000001" : "10000002") },
      totalDocuments: 1,
      documents: [{ index: 0, fileName: "Signed Offer Letter.pdf", bytes: Buffer.from(`%PDF-1.7 synthetic ${identity.recordId}`) }],
    })),
  });
}
