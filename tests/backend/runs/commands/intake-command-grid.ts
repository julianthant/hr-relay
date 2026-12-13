import { deriveIntakeParse } from "../../../../src/backend/processing/spreadsheet/intake-parser.js";
import { detectColumns,headerFingerprint } from "../../../../src/models/intake/mapping.js";
import type { IntakeParser } from "../../../../src/workflow-kit/intake-parser.js";

export const SHEET = "Cohort A";
const GRID: readonly (readonly string[])[] = [
  ["Work-study roster", "", ""],
  ["Employee ID#", "Effective Date", "Dept"],
  ["10456712", "07/01/2026", "Housing Dining Hospitality"],
  ["10-4567", "07/01/2026", "Housing Dining Hospitality"],
  ["10998801", "07/01/2026", "Student Affairs"],
];
export const HEADER_ROW = 1;
const COLUMNS = detectColumns(
  [...GRID[HEADER_ROW]],
  [["10456712", "10-4567", "10998801"], ["07/01/2026"], ["Housing Dining Hospitality"]],
);
export const LAYOUT_FINGERPRINT = headerFingerprint(COLUMNS);
export const EID_COLUMN = COLUMNS[0].sourceColumnId;
export const DATE_COLUMN = COLUMNS[1].sourceColumnId;
export const DEPT_COLUMN = COLUMNS[2].sourceColumnId;

export const OTHER_SHEET = "Cohort B";
const OTHER_GRID: readonly (readonly string[])[] = [
  ["EID", "Effective Date"],
  ["10111111", "08/01/2026"],
];

function grid(sheet: string) {
  if (sheet === SHEET) {
    return { state: "parsed" as const, sheets: [SHEET, OTHER_SHEET], sheet: SHEET, grid: GRID };
  }
  if (sheet === OTHER_SHEET) {
    return { state: "parsed" as const, sheets: [SHEET, OTHER_SHEET], sheet: OTHER_SHEET, grid: OTHER_GRID };
  }
  return {
    state: "refused" as const,
    code: "unknown-sheet" as const,
    message: `worksheet ${JSON.stringify(sheet)} is not in this workbook`,
  };
}

export const fixtureParser: IntakeParser = Object.freeze({
  parse: (request: Readonly<{ sheet: string; headerRowIndex: number | null }>) =>
    deriveIntakeParse(grid(request.sheet), request.headerRowIndex),
});
