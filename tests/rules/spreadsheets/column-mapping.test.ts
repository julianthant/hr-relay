import { expect, it } from 'vitest';
import { initializeMissingColumnBindings, prepareLinkedWorkbookColumns, prepareSpreadsheetColumns, spreadsheetHeaderDiagnostics } from '../../../src/rules/spreadsheets/column-mapping.js';
import type { EditableWorkbook } from '../../../src/rules/spreadsheets/workbook-io.js';

function workbook(): EditableWorkbook {
  return { name: 'Synthetic.xlsx', themes: [], hasFormulas: false, sheets: [
    { id: 'sheet', name: 'Sheet 1', width: 4, hidden: [], rows: [
      { id: 'intro', sourceRow: 3, cells: [{ value: 'Heading' }, { value: null }, { value: null }, { value: null }] },
      { id: 'header', sourceRow: 7, cells: [{ value: ' Employee ID ' }, { value: 'UCPath ID' }, { value: 'Other' }, { value: 'Legal name' }] },
      { id: 'data', sourceRow: 9, cells: [{ value: 10000001 }, { value: 10000002 }, { value: ' Unknown ' }, { value: 'Example' }] },
    ] },
  ] };
}

it('retains raw header text and exact noncontiguous source row through local and linked preparation and repair', () => {
  const source = workbook(), sheet = source.sheets[0];
  const repaired = initializeMissingColumnBindings({ ...source, sheets: [{ ...sheet, headerRow: 2 }] }, sheet.id);
  for (const document of [prepareSpreadsheetColumns(source), prepareLinkedWorkbookColumns(source), repaired]) {
    const [prepared] = document.sheets;
    expect(prepared).toMatchObject({ headerRow: 2, sourceHeaderRow: 7 });
    expect(prepared.rows).toBe(sheet.rows);
    expect(prepared.columnBindings?.map(binding => binding.sourceHeader)).toEqual([' Employee ID ', 'UCPath ID', 'Other', 'Legal name']);
  }
});

it('identifies competing suggestions and invalid header layouts separately from ordinary unmapped columns', () => {
  const [sheet] = prepareLinkedWorkbookColumns(workbook()).sheets;
  expect(sheet.columnBindings?.map(binding => binding.fieldId)).toEqual([null, null, null, 'fullName']);
  expect(spreadsheetHeaderDiagnostics(sheet)).toEqual({
    kind: 'ready',
    suggestions: [{ fieldId: 'eid', basis: 'header' }, { fieldId: 'eid', basis: 'header' },
      { fieldId: null, basis: 'unmapped' }, { fieldId: 'fullName', basis: 'header' }],
    ambiguities: [{ column: 0, fieldIds: ['eid'] }, { column: 1, fieldIds: ['eid'] }],
  });
  expect(spreadsheetHeaderDiagnostics(sheet, 99)).toEqual({ kind: 'invalid-header', reason: 'row-out-of-range' });
  expect(spreadsheetHeaderDiagnostics({ ...sheet, width: 5 })).toEqual({ kind: 'invalid-header', reason: 'width-mismatch' });
  const blank = { ...sheet, headerRow: 1, rows: [{ id: 'blank', cells: [' ', '', '', ''].map(value => ({ value })) }] };
  expect(spreadsheetHeaderDiagnostics(blank)).toEqual({ kind: 'invalid-header', reason: 'blank-header' });
});
