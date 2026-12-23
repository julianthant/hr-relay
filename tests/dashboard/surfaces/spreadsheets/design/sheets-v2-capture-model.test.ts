import assert from 'node:assert/strict';
import { afterEach, it } from 'vitest';
import { SavedWorkbookSchema } from '../../../../../src/models/dashboard/editable-workbook.js';
import { worksheetCapture } from '../../../../../src/dashboard/state/worksheet-capture.js';
import { worksheetCaptureOf } from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2-capture-model.js';
import { datasetOf, type Dataset } from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2-dataset-model.js';
import { newEditableWorkbook } from '../../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-editor-model.js';

function dataset(count: number): Dataset {
  const base = newEditableWorkbook(), row = base.sheets[0].rows[0];
  const sheet = { ...base.sheets[0], name: 'Roster 1', rows: Array.from({ length: count + 1 }, (_, index) => ({ ...row, id: `row-${String(index)}` })) };
  const workbook = { ...base, name: 'Fixture roster', libraryId: 'fixture-library', sheets: [sheet] };
  const at = '2026-12-21T00:00:00.000Z';
  const opened = SavedWorkbookSchema.parse({ libraryId: 'fixture-library', version: 3, createdAt: at, savedAt: at, workbook });
  return { ...datasetOf(sheet), layout: { sheet, authority: { opened, intent: undefined } } };
}

afterEach(() => { worksheetCapture.publish(undefined); });

it.each([
  ['sheet', { matches: undefined, first: undefined, last: undefined, count: 'All 4 rows', rowIds: ['row-1', 'row-2', 'row-3', 'row-4'] }],
  ['filtered', { matches: [0, 3], first: undefined, last: undefined, count: '2 matching rows', rowIds: ['row-1', 'row-4'] }],
  ['selected', { matches: [0, 2, 3], first: 1, last: 2, count: '2 selected rows', rowIds: ['row-3', 'row-4'] }],
] as const)('captures the %s rows with their saved version', (kind, { matches, first, last, count, rowIds }) => {
  const capture = worksheetCaptureOf(dataset(4), matches, first, last);
  assert.equal(capture?.label, `${count} in Roster 1, Fixture roster`);
  assert.deepEqual(capture?.scope, { kind, libraryId: 'fixture-library', sheetId: 'sheet-1', version: 3, rowIds });
});

it('explains an oversized capture and captures nothing for an empty match or an unsaved sheet', () => {
  const large = worksheetCaptureOf(dataset(201), undefined);
  assert.equal(large?.scope, undefined);
  assert.match(large?.refusal ?? '', /up to 200 rows/u);
  assert.equal(worksheetCaptureOf(dataset(4), []), undefined);
  assert.equal(worksheetCaptureOf({ ...dataset(4), layout: undefined }, undefined), undefined);
});

it('keeps a removed capture hidden until the rows change', () => {
  worksheetCapture.publish({ key: 'first', label: 'First' });
  worksheetCapture.dismiss();
  worksheetCapture.publish({ key: 'first', label: 'First' });
  assert.equal(worksheetCapture.read(), undefined);
  worksheetCapture.publish({ key: 'second', label: 'Second' });
  assert.equal(worksheetCapture.read()?.label, 'Second');
});
