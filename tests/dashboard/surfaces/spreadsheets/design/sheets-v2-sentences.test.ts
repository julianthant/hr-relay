import assert from 'node:assert/strict';
import { it } from 'vitest';
import { ERROR_CATALOG } from '../../../../../src/models/failures/error-catalog.js';
import { refusalSentence } from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2-sentences.js';

it.each([
  ['Wait for the pending column change.', 'Wait for the pending column change'],
  ['Column not found, reopen this spreadsheet', 'Column not found, reopen this spreadsheet'],
  ['The library is not ready, try again later', 'The library is not ready, try again later'],
  ['Check the pending library change before saving this spreadsheet.', 'Not saved, try again'],
  [ERROR_CATALOG.WORKBOOK_NOT_FOUND.text, 'Not saved, try again'],
  [ERROR_CATALOG.WORKBOOK_VERSION_CONFLICT.text, 'Changed elsewhere, try again'],
])('keeps a refusal that names a step and replaces one that does not: %s', (reason, sentence) => {
  assert.equal(refusalSentence(reason, { conflict: 'Changed elsewhere, try again', failure: 'Not saved, try again' }), sentence);
});
