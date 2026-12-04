import { useEffect, useMemo, useState } from "react";
import type { DashboardClient } from "../../client/index.js";
import { ERROR_CATALOG, ErrorCatalogCodeSchema } from "../../../models/failures/error-catalog.js";
import { DashboardClientError, schemaError } from "../../client/errors.js";
import { encodeEditableWorkbook, type EditableWorkbookWire } from "../../../models/dashboard/workbooks.js";
import type { InputRunSurface, TypedInputDraft } from "../../../models/workflow/ingress.js";
import { previewRunInput, type RunInputPreview } from "./run-start-model.js";

export interface WorkbookRowCoordinate {
  readonly sheetId: string;
  readonly rowId: string;
}

export type WorkbookRowChoice = WorkbookRowCoordinate & {
  readonly sourceLabel: string;
  readonly key: { readonly state: "available"; readonly value: string }
    | { readonly state: "unavailable"; readonly reason: "key-field-missing" | "key-binding-missing" | "key-binding-ambiguous" | "key-missing" | "key-not-text" | "key-blank" };
};

export const WORKBOOK_ROW_UNAVAILABLE_TEXT = {
  "key-field-missing": "This workflow has no lookup key.",
  "key-binding-missing": "The lookup key column is not mapped.",
  "key-binding-ambiguous": "The lookup key column has an ambiguous mapping.",
  "key-missing": "This row has no lookup key.",
  "key-not-text": "The lookup key must be text.",
  "key-blank": "The lookup key is blank.",
} satisfies Record<Extract<WorkbookRowChoice["key"], { state: "unavailable" }>["reason"], string>;

export function workbookRowChoices(workbook: EditableWorkbookWire, keyFieldId: string, selectedSheetId: string): readonly WorkbookRowChoice[] {
  const selected = workbook.sheets.find(sheet => sheet.id === selectedSheetId);
  if (selected === undefined) throw new Error(`RUN_WORKBOOK_SHEET_UNAVAILABLE: ${selectedSheetId}`);
  return [selected].flatMap(sheet => {
    const columns = sheet.columnBindings?.flatMap((binding, index) => binding.fieldId === keyFieldId ? [index] : []) ?? [];
    const headerRows = sheet.headerRow ?? 1;
    return sheet.rows.slice(headerRows).map((row, index): WorkbookRowChoice => {
      const coordinate = { sheetId: sheet.id, rowId: row.id, sourceLabel: `${sheet.name} · Row ${row.sourceRow ?? headerRows + index + 1}` };
      if (columns.length === 0) return { ...coordinate, key: { state: "unavailable", reason: "key-binding-missing" } };
      if (columns.length > 1) return { ...coordinate, key: { state: "unavailable", reason: "key-binding-ambiguous" } };
      const value = row.cells[columns[0]]?.value;
      if (value === undefined || value === null) return { ...coordinate, key: { state: "unavailable", reason: "key-missing" } };
      if (typeof value !== "string") return { ...coordinate, key: { state: "unavailable", reason: "key-not-text" } };
      if (value.trim().length === 0) return { ...coordinate, key: { state: "unavailable", reason: "key-blank" } };
      return { ...coordinate, key: { state: "available", value } };
    });
  });
}

const rowIdentity = ({ sheetId, rowId }: WorkbookRowCoordinate): string => JSON.stringify([sheetId, rowId]);

export function resolveWorkbookRowSelection(choices: readonly WorkbookRowChoice[], selected: readonly WorkbookRowCoordinate[]): readonly WorkbookRowChoice[] {
  const known = new Set(choices.map(rowIdentity));
  const identities = new Set<string>();
  for (const coordinate of selected) {
    const identity = rowIdentity(coordinate);
    if (!known.has(identity)) throw new Error("RUN_WORKBOOK_ROW_SELECTION_UNKNOWN");
    if (identities.has(identity)) throw new Error("RUN_WORKBOOK_ROW_SELECTION_DUPLICATE");
    identities.add(identity);
  }
  return choices.filter(choice => identities.has(rowIdentity(choice)));
}

export function previewWorkbookRows(surface: InputRunSurface, choices: readonly WorkbookRowChoice[], selected: readonly WorkbookRowCoordinate[], draft: TypedInputDraft = {}): RunInputPreview {
  const rows = resolveWorkbookRowSelection(choices, selected);
  const entries = rows.map((row, index) => ({ index, sourceText: `${row.sourceLabel}: ${row.key.state === "available" ? row.key.value : WORKBOOK_ROW_UNAVAILABLE_TEXT[row.key.reason]}` }));
  if (rows.length === 0) return { entries, submissions: [], problem: null };
  if (surface.workbookRows === undefined) return { entries, submissions: [], problem: "Saved-row input is unavailable for this workflow." };
  const declaration = surface.typedInput;
  if (declaration !== undefined && !declaration.modes.some(mode => Object.hasOwn(draft, declaration.modeField) && mode.value === draft[declaration.modeField]))
    return { entries, submissions: [], problem: `Choose ${declaration.modeLabel} before previewing selected rows.` };
  const submissions: RunInputPreview["submissions"][number][] = [];
  const problems: string[] = [];
  for (const row of rows) {
    if (row.key.state === "unavailable") {
      problems.push(`${row.sourceLabel}: ${WORKBOOK_ROW_UNAVAILABLE_TEXT[row.key.reason]}`);
      continue;
    }
    const preview = previewRunInput(surface, row.key.value, draft);
    const submission = preview.submissions[0];
    if (preview.problem !== null) problems.push(`${row.sourceLabel}: ${preview.problem}`);
    else if (preview.submissions.length !== 1) problems.push(`${row.sourceLabel}: A selected row must produce exactly one input.`);
    else if (submission === null || typeof submission !== "object" || Array.isArray(submission) || Reflect.get(submission, surface.workbookRows.inputField) !== row.key.value)
      problems.push(`${row.sourceLabel}: Parsed input must preserve the saved row key exactly.`);
    else submissions.push(submission);
  }
  return { entries, submissions: problems.length > 0 ? [] : submissions, problem: problems.length > 0 ? problems.join("\n") : null };
}


export function useWorkbookRows(client: Pick<DashboardClient, "workbookOpen">, identity: string, authority: object,
  enabled: boolean, ready: boolean, libraryId: string, version: number | undefined, keyFieldId: string | undefined, selectedSheetIds: readonly string[] | undefined) {
  const token = useMemo(() => ({ client, identity, authority, enabled, ready, libraryId, version, keyFieldId, selectedSheetIds }), [client, identity, authority, enabled, ready, libraryId, version, keyFieldId, selectedSheetIds]);
  const [loaded, setLoaded] = useState<{ token: object; state: "loading" | "ready" | "error"; choices: readonly WorkbookRowChoice[]; error: string | null }>();
  useEffect(() => {
    if (!enabled || !ready || version === undefined || keyFieldId === undefined || selectedSheetIds === undefined) return;
    let current = true;
    setLoaded(previous => ({ token, state: "loading", choices: previous?.choices ?? [], error: null }));
    void client.workbookOpen(libraryId).then(view => {
      if (!current) return;
      if (view.libraryId !== libraryId || view.version !== version) throw schemaError("Saved spreadsheet", "spreadsheet revision mismatch");
      const workbook = encodeEditableWorkbook(view.workbook);
      setLoaded({ token, state: "ready", choices: selectedSheetIds.flatMap(sheetId => workbookRowChoices(workbook, keyFieldId, sheetId)), error: null });
    }).catch((error: unknown) => {
      const code = ErrorCatalogCodeSchema.safeParse(error instanceof DashboardClientError && error.kind === "http" ? error.code : undefined);
      const publicCode = error instanceof DashboardClientError && (error.kind === "schema" || error.kind === "protocol")
        ? "BOUNDARY_VALIDATION_FAILED" : code.success ? code.data : "DASHBOARD_READ_FAILED";
      if (current) setLoaded(previous => ({ token, state: "error", choices: previous?.choices ?? [], error: ERROR_CATALOG[publicCode].text }));
    });
    return () => { current = false; };
  }, [client, token, enabled, ready, libraryId, version, keyFieldId, selectedSheetIds]);
  const state = !enabled ? "idle" : !ready ? "stale" : loaded?.token !== token ? "loading" : loaded.state;
  return { authority: token, state, choices: loaded?.choices ?? [], error: state === "error" ? loaded?.error ?? null : null };
}
