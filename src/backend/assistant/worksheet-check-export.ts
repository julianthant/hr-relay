import { randomUUID } from "node:crypto";
import type { AssistantReplyPart } from "../../models/dashboard/assistant.js";
import { WorkbookLibraryError } from "../workbooks/workbook-library-error.js";
import { crossCheckNotice } from "./separations-cross-check-reply.js";
import type { CrossCheckReply } from "./separations-cross-check.js";
import type { WorksheetCheckRow } from "./worksheet-check.js";
import type { RetainedCheck } from "./worksheet-check-plan.js";
import { CHECK_WORDING, checkInstant, worksheetCheckSourcePart } from "./worksheet-check-reply.js";
import type { CheckLibrary, WorksheetSourceRow } from "./worksheet-check-scope.js";

const HEADERS = ["Employee ID", "Source row", "Checked against", "Result", "Run", "Checked at", "Source worksheet", "Source workbook"];

function resultRows({ outcome, checkedAt }: RetainedCheck): readonly (readonly string[])[] {
  const wording = CHECK_WORDING[outcome.source], at = checkInstant(checkedAt);
  const label = { found: wording.found, "not-found": wording.missing, uncertain: "uncertain", failed: "failed to check", unchecked: "unchecked" } satisfies Record<WorksheetCheckRow["state"], string>;
  const line = (row: WorksheetSourceRow, eid: string, result: string, run = "") =>
    [eid, row.position, wording.against, result, run, at, outcome.worksheetName, outcome.workbookName];
  return [...outcome.rows.flatMap(({ eid, rows, state, run }) => rows.map(row => line(row, eid, label[state], run?.envelope.runId))),
    ...outcome.invalid.map(row => line(row, "", "no valid Employee ID, not checked"))];
}

export function exportWorksheetCheck(library: Pick<CheckLibrary, "create">, result: RetainedCheck): CrossCheckReply {
  const rows = [HEADERS, ...resultRows(result)].map(values => ({ id: randomUUID(), cells: values.map(value => ({ value })) }));
  const name = `Emergency Contact check ${result.checkedAt.slice(0, 16).replaceAll(":", "-").replace("T", " ")}.xlsx`;
  try {
    const { libraryId } = library.create({ name, themes: [], hasFormulas: false, sheets: [{ id: randomUUID(), name: "Check result", width: HEADERS.length, hidden: [], rows }] });
    const summary = `Saved the result with ${String(rows.length - 1)} source rows to Spreadsheets.`;
    const part: AssistantReplyPart = { kind: "text", runs: [{ kind: "plain", text: `${summary} ` }, { kind: "link", label: "Open the result", target: { kind: "workbook", libraryId } }] };
    return { modelText: summary, parts: [part, worksheetCheckSourcePart(result.outcome)] };
  } catch (error) {
    if (error instanceof WorkbookLibraryError) return crossCheckNotice("I could not save the result to Spreadsheets. Ask again to export it.");
    throw error;
  }
}
