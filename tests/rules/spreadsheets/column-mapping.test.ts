import { expect, it } from 'vitest';
import {
  exactSourceHeaderIndex, initializeMissingColumnBindings, prepareLinkedWorkbookColumns, prepareSpreadsheetColumns,
  sameHeaderWorksheets, spreadsheetHeaderDiagnostics, suggestSpreadsheetField,
} from '../../../src/rules/spreadsheets/column-mapping.js';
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

it('leaves identical Employee ID headers unmapped in either import and retains typed headers', () => {
  const source = workbook(), [sheet] = source.sheets;
  const date = new Date('2026-10-05T00:00:00.000Z');
  const header = { id: 'header', sourceRow: 7, cells: ['Employee ID', 'Employee ID', 12, date].map(value => ({ value })) };
  const duplicate = { ...source, sheets: [{ ...sheet, rows: [header, sheet.rows[2]] }] };
  for (const prepared of [prepareSpreadsheetColumns(duplicate), prepareLinkedWorkbookColumns(duplicate)]) {
    const [result] = prepared.sheets;
    expect(result.rows[0]).toBe(header);
    expect(result.columnBindings?.map(({ sourceHeader }) => sourceHeader)).toEqual(['Employee ID', 'Employee ID', '12', date.toISOString()]);
    expect(result.columnBindings?.map(({ fieldId, basis }) => [fieldId, basis])).toEqual(Array.from({ length: 4 }, () => [null, 'unmapped']));
    expect(spreadsheetHeaderDiagnostics(result)).toMatchObject({
      kind: 'ready', ambiguities: [{ column: 0, fieldIds: ['eid'] }, { column: 1, fieldIds: ['eid'] }],
    });
  }
});

it('proves the exact physical header row and raw typed values before allowing positional reuse', () => {
  const header = { sourceRow: 7, cells: [{ value: ' Employee ID ' }, { value: ' Employee ID ' }, { value: 12 }] };
  const intro = { sourceRow: 3, cells: [{ value: 'Intro' }, { value: null }, { value: null }] };
  const stored = { width: 3, headerRow: 2, sourceHeaderRow: 7, rows: [intro, header] };
  const incoming = { width: 3, rows: [header] };
  expect(exactSourceHeaderIndex(stored, incoming)).toBe(0);
  expect(exactSourceHeaderIndex(stored, { ...incoming, rows: [header, header] })).toBeUndefined();
  expect(exactSourceHeaderIndex(stored, { ...incoming, sourceHeaderRow: 8 })).toBeUndefined();
  expect(exactSourceHeaderIndex(stored, { ...incoming, rows: [{ ...header, sourceRow: 8 }] })).toBeUndefined();
  expect(exactSourceHeaderIndex(stored, { ...incoming, rows: [{ ...header, cells: [{ value: 'Employee ID' }, ...header.cells.slice(1)] }] })).toBeUndefined();
  expect(exactSourceHeaderIndex(stored, { ...incoming, rows: [{ ...header, cells: [...header.cells.slice(0, 2), { value: '12' }] }] })).toBeUndefined();
  expect(exactSourceHeaderIndex(stored, { ...incoming, rows: [{ ...header, cells: [...header.cells].reverse() }] })).toBeUndefined();
  expect(exactSourceHeaderIndex(stored, { ...incoming, width: 4 })).toBeUndefined();
});

it('leaves numeric profile IDs, names and email addresses unmapped without a recognized header', () => {
  const unmapped = { fieldId: null, basis: 'unmapped' };
  expect(suggestSpreadsheetField('Unknown', ['900001', '900002'])).toEqual(unmapped);
  expect(suggestSpreadsheetField('Unknown', ['Alex Example', 'Jordan Sample'])).toEqual(unmapped);
  expect(suggestSpreadsheetField('Unknown', ['alex@example.test', 'jordan@example.test'])).toEqual(unmapped);
});

it('returns matching worksheet IDs including the source in workbook order', () => {
  const document = workbook();
  const [sheet] = document.sheets;
  const worksheet = (id: string, header = 'Other') => ({
    ...sheet, id, name: id, headerRow: 2,
    rows: sheet.rows.map((row, index) => index === 1
      ? { ...row, cells: row.cells.map((cell, column) => column === 2 ? { value: header } : cell) }
      : row),
  });
  const bound = prepareLinkedWorkbookColumns({ ...document, sheets: [
    worksheet('zulu'), worksheet('different', 'Other '), worksheet('source'), worksheet('alpha'),
  ] });
  expect(sameHeaderWorksheets({ ...bound, sheets: [...bound.sheets, worksheet('unbound')] }, 'source'))
    .toEqual(['zulu', 'source', 'alpha']);
});
