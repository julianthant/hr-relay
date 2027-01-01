import { useMemo, useSyncExternalStore } from 'react';
import { ASSISTANT_WORKSHEET_ROWS_MAX, AssistantWorksheetScopeSchema, type AssistantWorksheetScope } from '../../../../models/dashboard/assistant.js';
import { spreadsheetHeaderRow } from '../../../../rules/spreadsheets/column-mapping.js';
import { worksheetCapture, type WorksheetCapture } from '../../../state/worksheet-capture.js';
import type { Dataset } from './sheets-v2-dataset-model.js';

function rowsLabel(kind: AssistantWorksheetScope['kind'], count: number): string {
  if (kind === 'sheet') return count === 1 ? '1 row' : `All ${String(count)} rows`;
  return `${String(count)} ${kind === 'selected' ? 'selected' : 'matching'} ${count === 1 ? 'row' : 'rows'}`;
}

export function worksheetCaptureOf(dataset: Dataset, matches: readonly number[] | undefined, first?: number, last?: number): WorksheetCapture | undefined {
  const sheet = dataset.layout?.sheet, opened = dataset.layout?.authority?.opened;
  if (sheet === undefined || opened === undefined) return undefined;
  const shown = matches ?? dataset.rows.map((_, index) => index);
  const rows = first === undefined || last === undefined ? shown : shown.slice(first, last + 1);
  if (rows.length === 0) return undefined;
  const kind = first !== undefined ? 'selected' : matches === undefined ? 'sheet' : 'filtered';
  const header = spreadsheetHeaderRow(sheet), rowIds = rows.map(index => sheet.rows[index + header].id);
  const { libraryId, version } = opened;
  const key = JSON.stringify([kind, libraryId, sheet.id, rowIds]);
  const label = `${rowsLabel(kind, rows.length)} in ${sheet.name}, ${opened.workbook.name}`;
  if (rows.length > ASSISTANT_WORKSHEET_ROWS_MAX) return { key, label, refusal: `A check reads up to ${String(ASSISTANT_WORKSHEET_ROWS_MAX)} rows. Select fewer.` };
  const scope = AssistantWorksheetScopeSchema.safeParse({ kind, libraryId, sheetId: sheet.id, version, rowIds });
  return scope.success ? { key, label, scope: scope.data } : { key, label, refusal: "These rows cannot be checked." };
}

export function useWorksheetCapture(dataset: Dataset, matches: readonly number[] | undefined, first: number | undefined, last: number | undefined): void {
  const hold = useMemo(() => worksheetCapture.hold(worksheetCaptureOf(dataset, matches, first, last)), [dataset, matches, first, last]);
  useSyncExternalStore(hold, () => undefined, () => undefined);
}
