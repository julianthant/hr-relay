import { Workbook, writeXlsx } from '@shbernal/ts-xlsx';
import { expect, it } from 'vitest';
import {
  importWorkbook,
  writeWorkbookCsv,
  writeWorkbookXlsx,
  type EditableWorkbook,
} from '../../../src/rules/spreadsheets/workbook-io.js';

function styledXlsxFixture(): ArrayBuffer {
  const workbook = new Workbook();
  workbook.setTheme({ colors: { accent1: '204060' } });
  const sheet = workbook.addWorksheet('Samples');
  sheet.addRows([['Label', 'Count', 'Active'], ['Sample, "A"', 42, true]]);
  sheet.getCell('A2').fill = { type: 'pattern', pattern: 'solid', fgColor: { theme: 4 } };
  sheet.getCell('B2').fill = { type: 'pattern', pattern: 'solid', fgColor: { theme: 4, tint: -0.5 } };
  sheet.getCell('C2').fill = { type: 'pattern', pattern: 'solid', fgColor: { indexed: 3 } };

  return Uint8Array.from(writeXlsx(workbook)).buffer;
}

function values(workbook: EditableWorkbook) {
  return workbook.sheets.map(sheet => sheet.rows.map(row => row.cells.map(cell => cell.value)));
}

function backgrounds(workbook: EditableWorkbook) {
  return workbook.sheets.map(sheet => sheet.rows.map(row => row.cells.map(cell => cell.background)));
}

it('resolves themed, tinted and indexed XLSX fills and preserves cell values through export', async () => {
  const expectedValues = [[['Label', 'Count', 'Active'], ['Sample, "A"', 42, true]]];
  const expectedBackgrounds = [[[undefined, undefined, undefined], ['#204060', '#102030', '#00ff00']]];
  const original = await importWorkbook('source.xlsx', styledXlsxFixture());
  expect(values(original)).toEqual(expectedValues);
  expect(backgrounds(original)).toEqual(expectedBackgrounds);

  const csv = writeWorkbookCsv(original.sheets[0]);
  const csvCopy = await importWorkbook('copy.csv', new TextEncoder().encode(csv).buffer);
  expect(values(csvCopy)).toEqual([[['Label', 'Count', 'Active'], ['Sample, "A"', '42', 'true']]]);

  const xlsxCopy = await importWorkbook('copy.xlsx', await writeWorkbookXlsx(original));
  expect(values(xlsxCopy)).toEqual(expectedValues);
  expect(backgrounds(xlsxCopy)).toEqual(expectedBackgrounds);
});
