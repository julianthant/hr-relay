import { expect, it } from 'vitest';
import { FileNotSent, fileProblem, filePreview, fileSize, fileType, isPicture, isSheet, nameParts } from '../../../../src/dashboard/surfaces/shell/assistant-file-model.js';
import { ASSISTANT_FAILURES } from '../../../../src/models/dashboard/assistant.js';

it.each([
  ['scan.PDF', 'PDF', false, false],
  ['badge.jpeg', 'JPEG', true, false],
  ['tracker.xlsx', 'XLSX', false, true],
  ['tracker.csv', 'CSV', false, true],
  ['notes', undefined, false, false],
])('reads the kind of %s from its name', (name, type, picture, sheet) => {
  expect([fileType(name), isPicture(name), isSheet(name)]).toEqual([type, picture, sheet]);
});

it('keeps the end of a long name apart, so only the middle is cut', () => {
  expect(nameParts('short-name.pdf')).toEqual(['short-name.pdf', '']);
  expect(nameParts('sample-emergency-contact-requests-2026.pdf')).toEqual(['sample-emergency-contact-reque', 'sts-2026.pdf']);
});

it.each([[0, '0 B'], [999, '999 B'], [9_100, '9.1 kB'], [2_000, '2 kB'], [48_400, '48 kB'], [3_260_000, '3.3 MB']])('writes %i bytes as %s', (bytes, size) => {
  expect(fileSize(bytes)).toBe(size);
});

it('shows the size when the pages of a PDF cannot be read', async () => {
  expect(await filePreview(new File(['not a document'], 'damaged.pdf'))).toEqual({ detail: '14 B' });
});

it('offers Retry only for a file that could work on the next try', () => {
  const refused = new Error(ASSISTANT_FAILURES.ASSISTANT_ATTACHMENT_TOO_LARGE);
  expect(fileProblem(refused)).toEqual({ words: 'Too large', retry: false });
  expect(fileProblem(new FileNotSent('file', refused))).toEqual({ words: 'Too large', retry: false });
  expect(fileProblem(new FileNotSent('file', new TypeError('Failed to fetch')))).toEqual({ words: 'Could not upload the file', retry: true });
  expect(fileProblem(new Error('worker closed'))).toEqual({ words: 'Could not read the file', retry: true });
});
