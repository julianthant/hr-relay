import { defineTask } from "../../../../workflow-kit/task.js";
import {
  ExtractSpreadsheet,
  ExtractSpreadsheetOutputSchema,
} from "../../../../models/processing/extraction/extract-spreadsheet.js";
import { rankHeaderRows } from "../../../../rules/intake/header-discovery.js";
import { detectColumns } from "../../../../models/intake/mapping.js";
import {
  parseSpreadsheetGrid,
  readArtifactBytes,
} from "../../spreadsheet/spreadsheet-grid.js";

const SAMPLE_LIMIT = 3;

function headerProblem(index: number, grid: string[][], sheet: string) {
  if (index >= grid.length) return `row ${String(index)} is beyond the ${String(grid.length)} rows in ${sheet}`;
  if (grid[index].every(cell => cell.trim().length === 0)) return `row ${String(index)} is blank`;
  if (index === grid.length - 1) return `row ${String(index)} has no data rows beneath it`;
  return undefined;
}

function detectData(grid: string[][], chosen: number) {
  const headers = grid[chosen];
  const dataRows = grid.slice(chosen + 1).filter((row) => row.some((cell) => cell.trim().length > 0));
  const samples = headers.map((_header, columnIndex) =>
    dataRows
      .map((row) => row[columnIndex] ?? "")
      .filter((cell) => cell.trim().length > 0)
      .slice(0, SAMPLE_LIMIT));
  const columns = detectColumns(headers, samples);
  return { columns, dataRows };
}

export const extractSpreadsheetTask = defineTask(ExtractSpreadsheet, {
  sessions: [],
  async run({ input, ctx }) {
    const bytes = await readArtifactBytes(() => ctx.artifacts.open(input.artifact));
    const parsed = await parseSpreadsheetGrid({
      bytes,
      artifactId: input.artifact.id,
      mediaType: input.artifact.mediaType,
      sheet: input.sheet,
    });
    if (parsed.state === "refused") return ctx.fail(parsed.code, parsed.message);
    const sheets = [...parsed.sheets];
    const sheet = parsed.sheet;
    const grid = parsed.grid.map((row) => [...row]);

    const discovery = rankHeaderRows(grid);
    const chosen = input.headerRowIndex ?? discovery.headerRowIndex;
    if (input.headerRowIndex !== undefined) {
      const problem = headerProblem(input.headerRowIndex, grid, sheet);
      if (problem !== undefined) return ctx.fail("invalid-header-selection", problem);
    }

    const headerCandidates = discovery.candidates.map((candidate) => ({
      rowIndex: candidate.rowIndex,
      cells: candidate.cells,
      confidence: candidate.confidence,
    }));

    if (chosen === null) {
      ctx.recordData([
        { direction: "read", field: "sheet", value: sheet },
        { direction: "read", field: "headerRowIndex", value: null },
      ]);
      return ExtractSpreadsheetOutputSchema.parse({
        sheets, sheet, headerRowIndex: null, headerCandidates, columns: [], rows: [], skippedRows: 0,
      });
    }

    const { columns, dataRows } = detectData(grid, chosen);
    ctx.recordData([
      { direction: "read", field: "sheet", value: sheet },
      { direction: "read", field: "headerRowIndex", value: chosen },
      { direction: "read", field: "columnCount", value: columns.length },
      { direction: "read", field: "rowCount", value: dataRows.length },
    ]);

    return ExtractSpreadsheetOutputSchema.parse({
      sheets, sheet, headerRowIndex: chosen, headerCandidates, columns, rows: dataRows, skippedRows: chosen + 1,
    });
  },
});
