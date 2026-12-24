import assert from 'node:assert/strict';
import { it } from 'vitest';
import { ERROR_CATALOG } from '../../../../../src/models/failures/error-catalog.js';
import { refusalSentence, syncFailureSentence } from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2-model.js';

it.each([
  [undefined, 'Could not sync Roster, try again'],
  ['WORKBOOK_SYNC_IMPORT_FAILED', 'Roster is not a workbook, change its link'],
  ['WORKBOOK_METADATA_UNSUPPORTED', 'Save Roster as plain values, then sync'],
  ['WORKBOOK_VERSION_CONFLICT', 'Roster changed, sync it again'],
  ['WORKBOOK_SYNC_LAYOUT_CHANGED', 'Restore the columns of Roster, then sync'],
  ['WORKBOOK_SYNC_CONTEXT_CHANGED', 'Settings changed, sync Roster again'],
  ['WORKBOOK_SYNC_LINK_REQUIRED', 'Link Roster to SharePoint before syncing'],
  ['WORKBOOK_SYNC_NOT_APPLIED', 'Could not apply Roster, sync it again'],
  ['SHAREPOINT_SIGN_IN_FAILED', 'SharePoint sign-in failed, sync Roster again'],
  ['SHAREPOINT_LINK_UNSUPPORTED', 'Give Roster a direct file link, then sync'],
  ['SHAREPOINT_DOWNLOAD_FAILED', 'Could not download Roster, sync it again'],
  ['SHAREPOINT_DOWNLOAD_TOO_LARGE', 'Make Roster smaller than 20 MB, then sync'],
])('says what to do next when a sync is refused with %s', (code, sentence) => {
  assert.equal(syncFailureSentence('Roster', code), sentence);
});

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
