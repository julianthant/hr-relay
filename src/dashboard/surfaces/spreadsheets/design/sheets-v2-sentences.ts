import { toastSentence } from '../../../ds/primitives/toast-model.js';
import { ERROR_CATALOG } from '../../../../models/failures/error-catalog.js';

const LINK = 'Choose a direct workbook link';
const remedies: Partial<Record<string, string>> = {
  WORKBOOK_NAME_EXISTS: 'That name is already in use',
  WORKBOOK_SYNC_IMPORT_FAILED: 'Choose a supported workbook',
  WORKBOOK_METADATA_UNSUPPORTED: 'Save as plain values, then sync',
  WORKBOOK_VERSION_CONFLICT: 'Workbook changed, sync again',
  WORKBOOK_SYNC_LAYOUT_CHANGED: 'Restore the columns, then sync',
  WORKBOOK_SYNC_CONTEXT_CHANGED: 'Settings changed, sync again',
  WORKBOOK_SYNC_LINK_REQUIRED: LINK,
  WORKBOOK_SYNC_NOT_APPLIED: 'Changes not applied, sync again',
  SHAREPOINT_SIGN_IN_FAILED: 'Sign in to SharePoint, then sync',
  SHAREPOINT_LINK_UNSUPPORTED: LINK,
  SHAREPOINT_DOWNLOAD_FAILED: 'Download failed, sync again',
  SHAREPOINT_DOWNLOAD_TOO_LARGE: 'The workbook is too large',
};
export const workbookFailure = (code?: string | null, fallback = 'Could not sync the spreadsheet') => remedies[code ?? ''] ?? fallback;

const NAMES_A_STEP = /^(?:Wait|Open|Save) |, (?:try again|reopen)/u;
export function refusalSentence(reason: string, { conflict, failure }: { conflict: string; failure: string }): string {
  if (reason === ERROR_CATALOG.WORKBOOK_VERSION_CONFLICT.text) return conflict;
  return NAMES_A_STEP.test(reason) ? toastSentence(reason, failure) : failure;
}
