import type { CandidateTableWire } from "../../../../models/dashboard/run-decision.js";
import type { RunWorkbookReferenceChoiceWire } from "../../../../models/dashboard/run-workbook-writes.js";
import type { ONBOARDING_ROSTER_NAME_FIELDS, ONBOARDING_ROSTER_TYPE_ID } from "../../../../models/workflows/onboarding/roster.js";

const ROSTER_TYPE: typeof ONBOARDING_ROSTER_TYPE_ID = "onboarding-roster";
const SHOWN_FIELDS: typeof ONBOARDING_ROSTER_NAME_FIELDS = ["email", "fullName", "livedName"];
const SOURCE_COLUMN = "row";

type AvailableChoice = Extract<RunWorkbookReferenceChoiceWire["resolution"], { state: "available" }>;
type Candidate = AvailableChoice["candidates"][number];
type TableRow = CandidateTableWire["rows"][number];
export type RosterField = Readonly<{ id: string; label: string; values: readonly string[]; differs: boolean }>;
export type RosterComparison = Readonly<{
  revision: string;
  sources: readonly Readonly<{ id: string; label: string; cellLabel: string }>[];
  fields: readonly RosterField[];
}>;

const servedRowId = ({ referenceDigest, sheetId, rowId }: Candidate): string =>
  [...(referenceDigest === undefined ? [] : [referenceDigest]), sheetId, rowId].join("/");

const names = (row: TableRow, candidate: Candidate): boolean =>
  row.id === servedRowId(candidate) && row.sheetId === candidate.sheetId && row.rowId === candidate.rowId;

function comparedTable({ candidates, decision }: AvailableChoice): CandidateTableWire | undefined {
  const [table, ...others] = decision?.options.flatMap(({ input }) => input?.kind === "candidate" ? [input.table] : []) ?? [];
  if (table === undefined || others.length > 0 || table.rows.length < 2 || table.rows.length !== candidates.length) return undefined;
  return table.rows.every(row => candidates.filter(candidate => names(row, candidate)).length === 1) ? table : undefined;
}

function sourceLabel(row: TableRow, index: number, rows: readonly TableRow[]): string {
  return rows.filter(({ name }) => name === row.name).length > 1 ? `${row.name} · Choice ${String(index + 1)}` : row.name;
}

function comparedSources(rows: readonly TableRow[]): RosterComparison["sources"] {
  const numbers = new Set(rows.flatMap(({ rowNumber }) => rowNumber === undefined ? [] : [rowNumber]));
  const numbered = numbers.size === rows.length;
  return rows.map((row, index) => {
    const label = sourceLabel(row, index, rows);
    return { id: row.id, label, cellLabel: numbered ? `Row ${String(row.rowNumber)}` : label };
  });
}

function comparedField({ id, label }: CandidateTableWire["columns"][number], rows: readonly TableRow[]): RosterField {
  const served = rows.map(row => row.cells.find(cell => cell.columnId === id)?.value ?? "");
  const shown = SHOWN_FIELDS.some(field => field === id);
  return { id, label, values: shown ? served : served.map(value => value === "" ? "" : "Filled"), differs: new Set(served).size > 1 };
}

export function rosterComparison({ typeId, resolution }: RunWorkbookReferenceChoiceWire): RosterComparison | undefined {
  if (typeId !== ROSTER_TYPE || resolution.state !== "available") return undefined;
  const table = comparedTable(resolution);
  if (table === undefined) return undefined;
  const { target, candidates } = resolution;
  return {
    revision: JSON.stringify([target, candidates.map(candidate => [servedRowId(candidate), candidate.workbookVersion])]),
    sources: comparedSources(table.rows),
    fields: table.columns.filter(({ id }) => id !== SOURCE_COLUMN).map(column => comparedField(column, table.rows)),
  };
}

export const differingFields = ({ fields }: RosterComparison): readonly RosterField[] =>
  fields.filter(({ id, differs }) => differs || id === "fullName");
