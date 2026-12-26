export const STANDALONE_START_PDF = "%PDF-1.7\nSynthetic Standalone OCR source\n%%EOF";

export function standaloneRosterWorkbook() {
  return { name: "OCR roster", themes: [], hasFormulas: false, sheets: [{
    id: "people", name: "People", width: 2, hidden: [], headerRow: 1,
    columnBindings: ["eid", "fullName"].map((fieldId, sourceColumn) => ({
      id: fieldId, sourceColumn, sourceHeader: fieldId, fieldId, basis: "manual" as const,
    })),
    rows: [
      { id: "header", cells: [{ value: "EID" }, { value: "Name" }] },
      { id: "example", cells: [{ value: "10000001" }, { value: "Example, Avery" }] },
    ],
  }] };
}
