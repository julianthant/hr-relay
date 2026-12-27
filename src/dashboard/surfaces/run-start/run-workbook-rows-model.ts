import { useEffect, useMemo, useState } from "react";
import type { DashboardClient } from "../../client/index.js";
import { ERROR_CATALOG, ErrorCatalogCodeSchema, type ErrorCatalogCode } from "../../../models/failures/error-catalog.js";
import { DashboardClientError, schemaError } from "../../client/errors.js";
import { encodeEditableWorkbook, type EditableWorkbookWire } from "../../../models/dashboard/workbooks.js";
import type { InputRunSurface, TypedInputDraft } from "../../../models/workflow/ingress.js";
import { previewRecordInput, type RunInputPreview } from "./run-start-input-preview.js";

interface WorkbookRowCoordinate {
  readonly sheetId: string;
  readonly rowId: string;
}

export type WorkbookRowChoice = WorkbookRowCoordinate & {
  readonly sourceLabel: string;
  readonly key: { readonly state: "available"; readonly value: string }
    | { readonly state: "unavailable"; readonly reason: "key-field-missing" | "key-binding-missing" | "key-binding-ambiguous" | "key-missing" | "key-not-text" | "key-blank" | "key-duplicate" };
  readonly censusKey?: string;
};

const WORKBOOK_ROW_UNAVAILABLE_TEXT = {
  "key-field-missing": "This workflow has no lookup key.",
  "key-binding-missing": "The lookup key column is not mapped.",
  "key-binding-ambiguous": "The lookup key column has an ambiguous mapping.",
  "key-missing": "This row has no lookup key.",
  "key-not-text": "The lookup key must be text.",
  "key-blank": "The lookup key is blank.",
  "key-duplicate": "The lookup key appears more than once in the selected worksheets.",
} satisfies Record<Extract<WorkbookRowChoice["key"], { state: "unavailable" }>["reason"], string>;

type SheetWire = EditableWorkbookWire["sheets"][number];
type RowKey = WorkbookRowChoice["key"];

function rowKey(row: SheetWire["rows"][number], columns: readonly number[]): RowKey {
  if (columns.length === 0) return { state: "unavailable", reason: "key-binding-missing" };
  if (columns.length > 1) return { state: "unavailable", reason: "key-binding-ambiguous" };
  const value = row.cells[columns[0]]?.value;
  if (value === undefined || value === null) return { state: "unavailable", reason: "key-missing" };
  if (typeof value !== "string") return { state: "unavailable", reason: "key-not-text" };
  if (value.trim().length === 0) return { state: "unavailable", reason: "key-blank" };
  return { state: "available", value };
}

export function workbookRowChoices(workbook: EditableWorkbookWire, keyFieldId: string, selectedSheetId: string): readonly WorkbookRowChoice[] {
  const sheet = workbook.sheets.find(entry => entry.id === selectedSheetId);
  if (sheet === undefined) throw new Error(`RUN_WORKBOOK_SHEET_UNAVAILABLE: ${selectedSheetId}`);
  const columns = sheet.columnBindings?.flatMap((binding, index) => binding.fieldId === keyFieldId && binding.basis !== "unmapped" ? [index] : []) ?? [];
  const headerRows = sheet.headerRow ?? 1;
  return sheet.rows.slice(headerRows).map((row, index): WorkbookRowChoice => {
    const value = columns.length === 1 ? row.cells[columns[0]]?.value : undefined;
    const censusKey = typeof value === "number" && Number.isFinite(value) ? String(value) : undefined;
    return { sheetId: sheet.id, rowId: row.id, sourceLabel: `${sheet.name} · Row ${row.sourceRow ?? headerRows + index + 1}`, key: rowKey(row, columns),
      ...(censusKey === undefined ? {} : { censusKey }) };
  });
}

function duplicateCensus(choice: WorkbookRowChoice): string | undefined {
  return choice.key.state === "available" ? choice.key.value : choice.censusKey;
}

export function uniqueWorkbookRowChoices(choices: readonly WorkbookRowChoice[]): readonly WorkbookRowChoice[] {
  const counts = new Map<string, number>();
  for (const choice of choices) {
    const census = duplicateCensus(choice);
    if (census !== undefined) counts.set(census, (counts.get(census) ?? 0) + 1);
  }
  return choices.map(choice => {
    const census = duplicateCensus(choice);
    return choice.key.state === "available" && census !== undefined && (counts.get(census) ?? 0) > 1
      ? { ...choice, key: { state: "unavailable", reason: "key-duplicate" } } : choice;
  });
}

type RowSubmission = RunInputPreview["submissions"][number];

function previewWorkbookRow(surface: InputRunSurface, inputField: string, row: WorkbookRowChoice, draft: TypedInputDraft): string | { submission: RowSubmission } {
  if (row.key.state === "unavailable") return WORKBOOK_ROW_UNAVAILABLE_TEXT[row.key.reason];
  const preview = previewRecordInput(surface, row.key.value, draft);
  const submission = preview.submissions[0];
  if (preview.problem !== null) return preview.problem;
  if (preview.submissions.length !== 1) return "A selected row must produce exactly one input.";
  if (submission === null || typeof submission !== "object" || Array.isArray(submission) || Reflect.get(submission, inputField) !== row.key.value)
    return "Check the lookup key in the spreadsheet for extra spaces or characters.";
  return { submission };
}

export function previewWorkbookRows(surface: InputRunSurface, rows: readonly WorkbookRowChoice[], draft: TypedInputDraft = {}): RunInputPreview {
  const entries = rows.map((row, index) => ({ index, sourceText: `${row.sourceLabel}: ${row.key.state === "available" ? row.key.value : WORKBOOK_ROW_UNAVAILABLE_TEXT[row.key.reason]}` }));
  if (rows.length === 0) return { entries, submissions: [], problem: null };
  if (surface.workbookRows === undefined) return { entries, submissions: [], problem: "Saved-row input is unavailable for this workflow." };
  const declaration = surface.typedInput;
  if (declaration !== undefined && !declaration.modes.some(mode => Object.hasOwn(draft, declaration.modeField) && mode.value === draft[declaration.modeField]))
    return { entries, submissions: [], problem: `Choose ${declaration.modeLabel} before previewing selected rows.` };
  const submissions: RunInputPreview["submissions"][number][] = [];
  const problems: string[] = [];
  const refusedIndexes: number[] = [];
  const rowProblems: { sheetId: string; rowId: string; text: string }[] = [];
  for (const [index, row] of rows.entries()) {
    const result = previewWorkbookRow(surface, surface.workbookRows.inputField, row, draft);
    if (typeof result === "string") {
      problems.push(`${row.sourceLabel}: ${result}`);
      refusedIndexes.push(index);
      rowProblems.push({ sheetId: row.sheetId, rowId: row.rowId, text: result });
    } else submissions.push(result.submission);
  }
  return { entries, submissions, problem: problems.length > 0 ? problems.join("\n") : null,
    ...(refusedIndexes.length === 0 ? {} : { refusedIndexes }),
    ...(rowProblems.length === 0 ? {} : { rowProblems }) };
}

export function runnableWorkbookRows(rows: readonly WorkbookRowChoice[], preview: RunInputPreview): readonly WorkbookRowChoice[] {
  if (preview.submissions.length === 0) return [];
  const refused = new Set(preview.refusedIndexes ?? []);
  return rows.filter((_, index) => !refused.has(index));
}

export function workbookRowLookupText(choice: WorkbookRowChoice, preview: RunInputPreview): string {
  if (choice.key.state === "unavailable") return `Skipped: ${WORKBOOK_ROW_UNAVAILABLE_TEXT[choice.key.reason]}`;
  const problem = preview.rowProblems?.find(item => item.sheetId === choice.sheetId && item.rowId === choice.rowId)?.text;
  return problem === undefined ? choice.key.value : `Skipped: ${problem}`;
}

export function workbookRowsRunCount(rows: readonly WorkbookRowChoice[], preview: RunInputPreview): number {
  if (preview.submissions.length > 0 || preview.refusedIndexes !== undefined) return preview.submissions.length;
  return rows.filter(choice => choice.key.state === "available").length;
}


type WorkbookRowsRead = Readonly<{
  client: Pick<DashboardClient, "workbookOpen">;
  identity: string;
  authority: object;
  enabled: boolean;
  suspended?: boolean;
  ready: boolean;
  libraryId: string;
  version: number | undefined;
  keyFieldId: string | undefined;
  selectedSheetIds: readonly string[] | undefined;
}>;
type WorkbookRowsLoad = { token: object; state: "loading" | "ready" | "error"; choices: readonly WorkbookRowChoice[]; error: string | null };

function workbookReadFailureCode(error: unknown): ErrorCatalogCode {
  if (error instanceof DashboardClientError && (error.kind === "schema" || error.kind === "protocol")) return "BOUNDARY_VALIDATION_FAILED";
  const code = ErrorCatalogCodeSchema.safeParse(error instanceof DashboardClientError && error.kind === "http" ? error.code : undefined);
  return code.success ? code.data : "DASHBOARD_READ_FAILED";
}

export function rowsFailureSentence(name: string | undefined, error: string | null): string {
  const failed = `Could not read ${name ?? "the saved spreadsheet"}`;
  return error === null || error === ERROR_CATALOG.DASHBOARD_READ_FAILED.text ? failed : `${failed}. ${error}`;
}

function workbookRowsState(enabled: boolean, ready: boolean, loaded: WorkbookRowsLoad | undefined, token: object) {
  if (!enabled) return "idle";
  if (!ready) return "stale";
  return loaded?.token !== token ? "loading" : loaded.state;
}

export function useWorkbookRows(read: WorkbookRowsRead) {
  const { client, identity, authority, enabled, suspended, ready, libraryId, version, keyFieldId, selectedSheetIds } = read;
  const token = useMemo(() => ({ client, identity, authority, enabled, ready, libraryId, version, keyFieldId, selectedSheetIds }),
    [client, identity, authority, enabled, ready, libraryId, version, keyFieldId, selectedSheetIds]);
  const [loaded, setLoaded] = useState<WorkbookRowsLoad>();
  const state = workbookRowsState(enabled, ready, loaded, token);
  useEffect(() => {
    if (suspended || state !== "loading" || version === undefined || keyFieldId === undefined || selectedSheetIds === undefined) return;
    const panel = new AbortController();
    setLoaded(previous => ({ token, state: "loading", choices: previous?.choices ?? [], error: null }));
    void client.workbookOpen(libraryId, panel.signal).then(view => {
      if (panel.signal.aborted) return;
      if (view.libraryId !== libraryId || view.version !== version) throw schemaError("Saved spreadsheet", "spreadsheet revision mismatch");
      const workbook = encodeEditableWorkbook(view.workbook);
      setLoaded({ token, state: "ready", choices: selectedSheetIds.flatMap(sheetId => workbookRowChoices(workbook, keyFieldId, sheetId)), error: null });
    }).catch((error: unknown) => {
      if (panel.signal.aborted) return;
      const text = ERROR_CATALOG[workbookReadFailureCode(error)].text;
      setLoaded(previous => ({ token, state: "error", choices: previous?.choices ?? [], error: text }));
    });
    return () => panel.abort();
  }, [client, token, suspended, state, libraryId, version, keyFieldId, selectedSheetIds]);
  return { authority: token, state, choices: loaded?.choices ?? [], error: state === "error" ? loaded?.error ?? null : null };
}
