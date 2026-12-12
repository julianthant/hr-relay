
import { defineTask, type ReadTaskImpl } from "../../../../workflow-kit/task.js";
import { MatchSpreadsheet } from "../../../../models/processing/roster/match-spreadsheet.js";
import {
  isCellCoercionError,
  type CellLocation,
} from "../../../../models/fields/cell-coercion.js";
import { CANONICAL_FIELDS } from "../../../../models/fields/registry.js";
import { EidSchema } from "../../../../rules/identity/ids.js";
import type { ColumnBinding, DetectedColumn } from "../../../../models/intake/mapping.js";
import { detectColumns, headerFingerprint } from "../../../../models/intake/mapping.js";
import {
  matchRosterSubjects,
  RosterMatchSubjectSchema,
  RosterRowFactsSchema,
  type RosterRowFacts,
} from "../../../../rules/matching/roster-match.js";
import {
  parseSpreadsheetGrid,
  readArtifactBytes,
} from "../../spreadsheet/spreadsheet-grid.js";

const SAMPLE_LIMIT = 3;

type CellCoercion =
  | Readonly<{ coerced: true; value: unknown }>
  | Readonly<{ coerced: false; reason: string }>;

function attemptCoercion(
  coerce: (raw: string, location: CellLocation) => unknown,
  raw: string,
  location: CellLocation,
): CellCoercion {
  try {
    return { coerced: true, value: coerce(raw, location) };
  } catch (error) {
    if (!isCellCoercionError(error)) throw error;
    return { coerced: false, reason: error.reason };
  }
}

type RosterInput = Parameters<ReadTaskImpl<typeof MatchSpreadsheet>["run"]>[0]["input"];
type Bound = { binding: ColumnBinding; column: DetectedColumn };
type DataRow = { cells: readonly string[]; sourceRow: number };

function rosterColumns(grid: readonly (readonly string[])[], mapping: RosterInput["mapping"]) {
  const headers = grid[mapping.headerRowIndex] ?? [];
  const dataRows = grid
    .map((cells, gridRow) => ({ cells, sourceRow: gridRow + 1 }))
    .slice(mapping.headerRowIndex + 1)
    .filter(({ cells }) => cells.some((cell) => cell.trim().length > 0));

  const samples = headers.map((_header, columnIndex) =>
    dataRows
      .map(({ cells }) => cells[columnIndex] ?? "")
      .filter((cell) => cell.trim().length > 0)
      .slice(0, SAMPLE_LIMIT));
  const detected = detectColumns(headers, samples);
  return { dataRows, detected };
}

function rosterBindings(detected: readonly DetectedColumn[], mapping: RosterInput["mapping"]) {
  const detectedById = new Map(detected.map((column) => [column.sourceColumnId, column]));
  const bindingFor = (canonicalFieldId: "eid" | "fullName"): Bound | undefined => {
    const binding = mapping.bindings.find((candidate) => candidate.canonicalFieldId === canonicalFieldId);
    if (binding === undefined) return undefined;
    const column = detectedById.get(binding.sourceColumnId);
    if (column === undefined) {
      throw new Error(
        `roster mapping binds ${canonicalFieldId} to column ${binding.sourceColumnId}, `
        + "which the mapping's own layout does not contain",
      );
    }
    return { binding, column };
  };
  return bindingFor;
}

function rosterFacts(input: RosterInput, dataRows: DataRow[], eidBound: Bound, nameBound: Bound) {
  const { mapping } = input;
  let eidCellsUnusable = 0;
  let nameCellsUnusable = 0;
  const roster: RosterRowFacts[] = dataRows.map(({ cells, sourceRow }) => {
    const locationFor = (bound: Bound): CellLocation => ({
      workflow: mapping.workflow,
      readAt: input.readAt,
      sourceRow,
      header: bound.column.header,
      targetFieldId: bound.binding.targetFieldId,
    });
    const rawEid = cells[eidBound.column.currentIndex] ?? "";
    const rawName = cells[nameBound.column.currentIndex] ?? "";
    let eid: RosterRowFacts["eid"] = null;
    if (rawEid.trim().length > 0) {
      const attempt = attemptCoercion(CANONICAL_FIELDS.eid.coerce, rawEid, locationFor(eidBound));
      if (attempt.coerced) eid = EidSchema.parse(attempt.value);
      else eidCellsUnusable += 1;
    }
    let name: RosterRowFacts["name"] = null;
    if (rawName.trim().length > 0) {
      const attempt = attemptCoercion(CANONICAL_FIELDS.fullName.coerce, rawName, locationFor(nameBound));
      if (attempt.coerced) name = String(attempt.value);
      else nameCellsUnusable += 1;
    }
    return RosterRowFactsSchema.parse({ sourceRow, eid, name });
  });

  return { roster, eidCellsUnusable, nameCellsUnusable };
}

export const matchSpreadsheetTask = defineTask(MatchSpreadsheet, {
  sessions: [],
  async run({ input, ctx }) {
    const bytes = await readArtifactBytes(() => ctx.artifacts.open(input.rosterFileRef));
    const parsed = await parseSpreadsheetGrid({
      bytes,
      artifactId: input.rosterFileRef.id,
      mediaType: input.rosterFileRef.mediaType,
      sheet: input.sheet,
    });

    if (parsed.state === "refused") return ctx.fail("roster-unreadable", parsed.message);

    const { mapping } = input;
    if (mapping.headerRowIndex >= parsed.grid.length - 1) {
      return ctx.fail(
        "mapping-mismatch",
        `the mapping's header row ${String(mapping.headerRowIndex)} leaves no data rows in this `
        + `${String(parsed.grid.length)}-row worksheet — this is not the file the mapping was built for`,
      );
    }
    const { dataRows, detected } = rosterColumns(parsed.grid, mapping);
    if (headerFingerprint(detected) !== mapping.fingerprint) {
      return ctx.fail("mapping-mismatch", "this roster file's columns are not the layout the mapping was built for — re-map the roster");
    }

    const bindingFor = rosterBindings(detected, mapping);
    const eidBound = bindingFor("eid");
    if (eidBound === undefined) {
      return ctx.fail("no-eid-column", "the roster mapping binds no EID column; a roster that cannot name an EID cannot resolve one");
    }
    const nameBound = bindingFor("fullName");
    if (nameBound === undefined) {
      return ctx.fail("no-name-column", "the roster mapping binds no name column; name evidence is what a roster match is");
    }

    const { roster, eidCellsUnusable, nameCellsUnusable } = rosterFacts(input, dataRows, eidBound, nameBound);
    const subjects = input.subjects.map((subject) => RosterMatchSubjectSchema.parse(subject));
    const matches = matchRosterSubjects(subjects, roster);

    ctx.recordData([{ direction: "read", field: "matches", value: matches }]);
    ctx.log.info("roster match completed", { rosterRows: roster.length, subjects: subjects.length, eidCellsUnusable, nameCellsUnusable });

    return { matches: [...matches] };
  },
});
