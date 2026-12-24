import { PDFDocument } from '@cantoo/pdf-lib';
import { expect, it } from 'vitest';
import { filePreview } from '../../../../src/dashboard/surfaces/shell/assistant-file-model.js';
import { pdfPageCount } from '../../../../src/dashboard/surfaces/shell/assistant-pdf-pages.js';

async function pdf(pages: number, useObjectStreams: boolean): Promise<Uint8Array<ArrayBuffer>> {
  const document = await PDFDocument.create();
  for (let page = 0; page < pages; page += 1) document.addPage();
  return new Uint8Array(await document.save({ useObjectStreams }));
}
const ascii = (text: string) => new Uint8Array(new TextEncoder().encode(text));
const catalog = (pages: string, trailer = '') => `%PDF-1.4\n1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj\n${pages}\ntrailer\n<</Root 1 0 R${trailer}>>\n`;
const tree = (count: number) => `2 0 obj\n<</Type/Pages/Kids[]/Count ${String(count)}>>\nendobj`;

it.each([
  [1, true, '1 page'],
  [1, false, '1 page'],
  [12, true, '12 pages'],
  [12, false, '12 pages'],
])('says that a PDF with %i pages and packed objects %s has %s', async (pages, packed, detail) => {
  expect(await filePreview(new File([await pdf(pages, packed)], 'scan.pdf'))).toEqual({ detail });
});

it('counts the pages of the last saved version', async () => {
  expect(await pdfPageCount(ascii(`${catalog(tree(9))}${tree(4)}\ntrailer\n<</Root 1 0 R>>\n`))).toBe(4);
});

it.each([
  ['an encrypted PDF', catalog(tree(3), '/Encrypt 5 0 R'), 'The PDF is encrypted'],
  ['a PDF without a catalog', '%PDF-1.4\n', 'The PDF names no catalog'],
  ['a PDF without its page tree', catalog(''), 'The PDF names no page count'],
])('refuses %s', async (_, text, refusal) => {
  await expect(pdfPageCount(ascii(text))).rejects.toThrow(refusal);
});
