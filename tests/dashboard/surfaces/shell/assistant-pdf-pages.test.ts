import { deflateSync } from 'node:zlib';
import { PDFDocument } from '@cantoo/pdf-lib';
import { expect, it } from 'vitest';
import { filePreview, fileSize } from '../../../../src/dashboard/surfaces/shell/assistant-file-model.js';
import { pdfPageCount } from '../../../../src/dashboard/surfaces/shell/assistant-pdf-pages.js';

async function pdf(pages: number, useObjectStreams: boolean): Promise<Uint8Array<ArrayBuffer>> {
  const document = await PDFDocument.create();
  for (let page = 0; page < pages; page += 1) document.addPage();
  return new Uint8Array(await document.save({ useObjectStreams }));
}
const bytesOf = (text: string) => new Uint8Array(Buffer.from(text, 'latin1'));
const catalog = (pages: string, trailer = '') => `%PDF-1.4\n1 0 obj\n<</Type/Catalog/Pages 2 0 R>>\nendobj\n${pages}\ntrailer\n<</Root 1 0 R${trailer}>>\n`;
const tree = (count: number | string) => `2 0 obj\n<</Type/Pages/Kids[]/Count ${String(count)}>>\nendobj`;
const inner = catalog(tree(9));
const attached = (type: string) => `${catalog(tree(3))}7 0 obj\n<<${type}/Length ${String(inner.length)}>>\nstream\n${inner}\nendstream\nendobj\n`;
const zeros = deflateSync(Buffer.alloc(17 * 1024 * 1024)).toString('latin1');
const zeroObjects = (number: number) => `${String(number)} 0 obj\n<</Type/ObjStm/N 1/First 4/Filter/FlateDecode/Length ${String(zeros.length)}>>\nstream\n${zeros}\nendstream\nendobj\n`;
const linearized = `%PDF-1.4
8 0 obj
<</Linearized 1/L 900/H[400 40]/O 10/E 600/N 3/T 800>>
endobj
xref
8 4
0000000009 00000 n
trailer
<</Size 12/Root 9 0 R/Prev 800>>
startxref
0
%%EOF
9 0 obj
<</Type/Catalog/Pages 1 0 R>>
endobj
11 0 obj
<</S 36/Length 12 0 R>>
stream
hint
endstream
endobj
12 0 obj
4
endobj
10 0 obj
<</Type/Page/Parent 1 0 R>>
endobj
1 0 obj
<</Type/Pages/Kids[10 0 R 2 0 R 3 0 R]/Count 3>>
endobj
2 0 obj
<</Type/Page/Parent 1 0 R>>
endobj
3 0 obj
<</Type/Page/Parent 1 0 R>>
endobj
xref
0 8
0000000000 65535 f
trailer
<</Size 8>>
startxref
80
%%EOF
`;

it.each([
  [1, true, '1 page'],
  [1, false, '1 page'],
  [12, true, '12 pages'],
  [12, false, '12 pages'],
])('says that a PDF with %i pages and packed objects %s has %s', async (pages, packed, detail) => {
  expect(await filePreview(new File([await pdf(pages, packed)], 'scan.pdf'))).toEqual({ detail });
});

it('counts the pages of the last saved version', async () => {
  expect(await pdfPageCount(bytesOf(`${catalog(tree(9))}${tree(4)}\ntrailer\n<</Root 1 0 R>>\n`))).toBe(4);
});

it('counts the pages of a linearized file, whose catalog comes before its page tree', async () => {
  expect(await pdfPageCount(bytesOf(linearized))).toBe(3);
});

it.each([
  ['an encrypted PDF', catalog(tree(3), '/Encrypt 5 0 R'), 'The PDF is encrypted'],
  ['a PDF without a catalog', '%PDF-1.4\n', 'The PDF names no catalog'],
  ['a PDF without its page tree', catalog(''), 'The PDF names no page count'],
  ['objects that overlap', `%PDF-1.4\n5 0 obj ${catalog(tree(3)).slice(9)}`, 'The PDF names no page tree'],
  ['an object without its end', `${catalog(tree(3))}${'1 0 obj '.repeat(3)}`, 'The PDF leaves an object open'],
  ['a stream longer than its object', `${catalog(tree(3))}7 0 obj\n<</Length 900>>\nstream\nabc\nendstream\nendobj\n`, 'The PDF names a stream longer than its object'],
  ['streams that together unpack to too many bytes', `${catalog(tree(3))}${zeroObjects(7)}${zeroObjects(8)}`, 'The PDF unpacks to too many bytes'],
  ['a page count that is a reference', catalog(tree('7 0 R')), 'The PDF names no page count'],
  ['a PDF that holds another PDF', attached('/Type/EmbeddedFile'), 'The PDF holds another file'],
  ['a PDF that holds another PDF without saying so', attached(''), 'The PDF names a stream longer than its object'],
  ['a PDF without pages', catalog(tree(0)), 'The PDF has no pages'],
])('refuses %s and shows the size instead', async (_, text, refusal) => {
  const bytes = bytesOf(text);
  await expect(pdfPageCount(bytes)).rejects.toThrow(refusal);
  expect(await filePreview(new File([bytes], 'scan.pdf'))).toEqual({ detail: fileSize(bytes.byteLength) });
});

it('refuses a stream length behind many blanks', async () => {
  const text = `${catalog(tree(3))}7 0 obj\n<</Length 8 0 R>>\nstream\nabc\nendstream\nendobj\n8 0 obj${' '.repeat(10)}3\nendobj\n`;
  await expect(pdfPageCount(bytesOf(text))).rejects.toThrow('The PDF names no stream length');
});
