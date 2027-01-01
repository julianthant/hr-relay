// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'vitest';
import { prepareSpreadsheetColumns, setSpreadsheetHeaderRow } from '../../../../src/rules/spreadsheets/column-mapping.js';
import {
  selectSpreadsheetColumns,
  setSpreadsheetColumnField,
  spreadsheetColumnErrors,
  spreadsheetColumnValueIssues,
  spreadsheetRowsWithoutEid,
} from '../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-column-import-model.js';
import { newEditableWorkbook } from '../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-editor-model.js';
import type { EditableWorkbook } from '../../../../src/rules/spreadsheets/workbook-io.js';
import {
  registerLocalSpreadsheet,
  registeredSpreadsheetWorkbook,
  resetSpreadsheetMocks,
  searchMockSpreadsheet,
} from '../../../support/fixtures/dashboard/spreadsheet-mock-model.js';

{
const fixture = (): EditableWorkbook => {
  const book = newEditableWorkbook();
  return { ...book, sheets: [{ ...book.sheets[0], width: 4, rows: [
    { id: 'header', cells: [{ value: 'Name' }, { value: 'Private note' }, { value: 'Start date' }, { value: 'Hired' }] },
    { id: 'subject', cells: [{ value: 'Jordan', background: '#ff0000', fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFF0000' } } }, { value: 'excluded-secret' }, { value: new Date('2026-10-05T00:00:00Z') }, { value: true }] },
    { id: 'number', cells: [{ value: 10000001 }, { value: 'excluded-second' }, { value: null }, { value: false }] },
  ] }, { ...book.sheets[0], id: 'omitted', name: 'Other sheet', hidden: [0, 1, 2] }] };
};
describe('selected spreadsheet import', () => {
  afterEach(resetSpreadsheetMocks);

  it('physically removes excluded columns and sheets, preserving typed values, fills and row identities', () => {
    const source = fixture();
    const prepared = prepareSpreadsheetColumns(source);
    const pending = { ...prepared, sheets: [{ ...prepared.sheets[0], hidden: [1] }, { ...prepared.sheets[1], hidden: [0, 1, 2] }] };
    const selected = selectSpreadsheetColumns(pending);
    assert.equal(selected.sheets.length, 1);
    assert.equal(selected.sheets[0].width, 3);
    assert.deepEqual(selected.sheets[0].rows[0].cells.map(cell => cell.value), ['Name', 'Start date', 'Hired']);
    assert.equal(selected.sheets[0].rows[1].id, 'subject');
    assert.equal(selected.sheets[0].rows[1].cells[0], source.sheets[0].rows[1].cells[0]);
    assert(selected.sheets[0].rows[1].cells[1].value instanceof Date);
    assert.equal(selected.sheets[0].rows[1].cells[2].value, true);
    assert.equal(selected.sheets[0].rows[2].cells[0].value, 10000001);
    assert.equal(source.sheets[0].width, 4);
    assert.equal(source.sheets[0].rows[0].cells[0].value, 'Name');
    const registered = registerLocalSpreadsheet(selected);
    assert.equal(registered.sheets[0].mapping.length, 3);
    assert(!JSON.stringify(registeredSpreadsheetWorkbook(registered)).includes('excluded-secret'));
    assert.equal(searchMockSpreadsheet(registered, selected.sheets[0].name, 'excluded-secret').length, 0);
  });
  it('requires mapped fields and rejects duplicate field IDs without rewriting source headers', () => {
    const book = newEditableWorkbook();
    const sheet = setSpreadsheetColumnField(setSpreadsheetColumnField(book.sheets[0], 1, 'fullName'), 2, null);
    const duplicate = { ...book, sheets: [sheet] };
    assert.equal(spreadsheetColumnErrors(duplicate).length, 1);
    assert.throws(() => selectSpreadsheetColumns(duplicate), /SPREADSHEET_COLUMNS_INVALID/);
    assert.throws(() => selectSpreadsheetColumns({ ...book, sheets: [{ ...book.sheets[0], hidden: [0, 1, 2] }] }), /Select at least one/);
    const prepared = prepareSpreadsheetColumns(duplicate);
    assert.equal(prepared.sheets[0].rows[0].cells[2].value, 'Notes');
    assert.equal(duplicate.sheets[0].columnBindings![2].fieldId, null);
    assert.equal(spreadsheetColumnErrors(prepared).length, 0);
  });
});
}

{
const book = (values: readonly (readonly string[])[]): EditableWorkbook => ({
  name: 'Fictional.csv',
  themes: [],
  hasFormulas: false,
  sheets: [{
    id: 'sheet',
    name: 'Roster',
    width: values[0].length,
    hidden: [],
    rows: values.map((cells, i) => ({ id: `row-${i}`, cells: cells.map(value => ({ value })) }))
  }]
});
describe('typed spreadsheet field contract', () => {
  afterEach(resetSpreadsheetMocks);

  it('detects headers below a preamble and retains original column and header-row provenance', () => {
    const source = book([['Student applicants', '', '', ''], ['Oct 5', '', '', ''], ['Legal Name', 'UCPath ID', 'Personal Email', 'Unneeded'], ['Jordan Lee', '10000001', 'jordan@example.com', 'discarded']]);
    const pending = prepareSpreadsheetColumns(source), sheet = pending.sheets[0];
    assert.equal(sheet.headerRow, 3);
    assert.equal(sheet.columnBindings![1].fieldId, 'eid');
    assert.deepEqual(spreadsheetColumnErrors(pending), []);
    const selected = selectSpreadsheetColumns({ ...pending, sheets: [{ ...sheet, hidden: [3] }] });
    assert.equal(selected.sheets[0].sourceHeaderRow, 3);
    assert.equal(selected.sheets[0].headerRow, 1);
    assert.deepEqual(selected.sheets[0].rows.map(row => row.id), ['row-2', 'row-3']);
    assert.equal(selected.sheets[0].columnBindings![1].sourceColumn, 1);
    assert.equal(selected.sheets[0].columnBindings![1].sourceHeader, 'UCPath ID');
    const changedHeader = setSpreadsheetHeaderRow(selected.sheets[0], 2);
    assert.equal(changedHeader.sourceHeaderRow, 4);
    assert.deepEqual(
      changedHeader.columnBindings.map(binding => binding.id),
      selected.sheets[0].columnBindings!.map(binding => binding.id),
    );
    const remapped = setSpreadsheetColumnField(changedHeader, 1, 'roster.notes');
    const reselected = selectSpreadsheetColumns({ ...selected, sheets: [{ ...remapped, hidden: [0] }] }).sheets[0];
    assert.equal(reselected.headerRow, 1);
    assert.equal(reselected.sourceHeaderRow, 4);
    assert.deepEqual(reselected.columnBindings!.map(({ sourceColumn, sourceHeader }) => [sourceColumn, sourceHeader]), [
      [1, '10000001'],
      [2, 'jordan@example.com'],
    ]);
    assert.equal(reselected.columnBindings![0].fieldId, 'roster.notes');
    assert.deepEqual(reselected.rows.map(row => row.id), ['row-3']);
    assert.equal(reselected.rows[0].cells[0], source.sheets[0].rows[3].cells[1]);
    assert.equal(reselected.rows[0].cells[1], source.sheets[0].rows[3].cells[2]);
    assert(!JSON.stringify(selected).includes('discarded'));
    const manual = setSpreadsheetColumnField(sheet, 3, 'roster.notes');
    assert.equal(setSpreadsheetHeaderRow(manual, 2).columnBindings[3].fieldId, null);
    assert.throws(() => setSpreadsheetHeaderRow(sheet, 99), /SPREADSHEET_HEADER_ROW_INVALID/);
  });
  it('checks all data rows and rejects duplicate mappings only among kept columns', () => {
    const prepared = prepareSpreadsheetColumns(book([['UCPath ID', 'Employee ID'], ...Array.from({ length: 30 }, () => ['10000001', '10000002']), ['99999999', '10000003']]));
    const [sheet] = prepared.sheets;
    const pending = { ...prepared, sheets: [setSpreadsheetColumnField(setSpreadsheetColumnField(sheet, 0, 'eid'), 1, 'eid')] };
    assert.match(spreadsheetColumnErrors(pending).join(), /mapped more than once/);
    assert.match(spreadsheetColumnValueIssues(pending).join(), /row 32/);
    assert.throws(() => selectSpreadsheetColumns(pending), /SPREADSHEET_COLUMNS_INVALID/);
    assert.equal(spreadsheetColumnErrors({ ...pending, sheets: [{ ...pending.sheets[0], hidden: [0] }] }).length, 0);
  });
  it('counts rows whose Employee ID is blank or unusable, skipping empty rows and unkept columns', () => {
    const pending = prepareSpreadsheetColumns(book([['UCPath ID', 'Legal Name'], ['10000001', 'Example, Avery'], ['pending', 'Example, Blake'], ['', 'Example, Casey'], ['note:10000002', 'Example, Dana'], [' 10000003 ', 'Example, Emery'], ['-10000004', 'Example, Finley'], ['10000009.5', 'Example, Gray'], ['10000006', 'Example, Harper'], ['', '']]));
    Reflect.set(pending.sheets[0].rows[8].cells, 0, { value: 10000006.5 });
    assert.equal(spreadsheetRowsWithoutEid(pending), 6);
    assert.equal(spreadsheetRowsWithoutEid({ ...pending, sheets: [{ ...pending.sheets[0], hidden: [0] }] }), 0);
  });
});
}

{
const book = (values: readonly (readonly string[])[]): EditableWorkbook => ({
  name: 'Synthetic.csv',
  themes: [],
  hasFormulas: false,
  sheets: [{
    id: 'sheet',
    name: 'Roster',
    width: values[0].length,
    hidden: [],
    rows: values.map((cells, i) => ({ id: `row-${i}`, cells: cells.map(value => ({ value })) }))
  }]
});
describe('arbitrary roster columns', () => {
  it('imports trackers and unknown headers while locating and retaining invalid canonical values', () => {
    const source = book([['Roster', '', '', ''], ['', '', '', ''], ['', '', '', ''], ['', '', '', ''],
      ['UCPath ID', 'Entered in UCPath', 'Date background entered', 'Unfamiliar tracker'],
      ['10000001', 'JZ 05/29/26', '6.16.26 KM', '  untouched  ']]);
    const pending = prepareSpreadsheetColumns(source);
    assert.equal(pending.sheets[0].headerRow, 5);
    assert.deepEqual(spreadsheetColumnErrors(pending), []);
    const selected = selectSpreadsheetColumns(pending);
    assert.deepEqual(selected.sheets[0].rows[1].cells.map(cell => cell.value), source.sheets[0].rows[5].cells.map(cell => cell.value));
    const invalid = prepareSpreadsheetColumns(book([['UCPath ID', 'Notes'], ['10000001', 'fine'], ['pending', 'retained']]));
    assert.match(spreadsheetColumnValueIssues(invalid).join(), /row 3/);
    assert.deepEqual(spreadsheetColumnErrors(invalid), []);
    assert.equal(selectSpreadsheetColumns(invalid).sheets[0].rows[2].cells[0].value, 'pending');
  });
});
}
