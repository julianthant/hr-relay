import { toastSentence } from '../../../ds/primitives/toast-model.js';
import { ERROR_CATALOG } from '../../../../models/failures/error-catalog.js';

export const SYNC_FAILED = 'Could not sync the spreadsheet';

const NAMES_A_STEP = /^(?:Wait|Open|Save) |, (?:try again|reopen)/u;
export function refusalSentence(reason: string, { conflict, failure }: { conflict: string; failure: string }): string {
  if (reason === ERROR_CATALOG.WORKBOOK_VERSION_CONFLICT.text) return conflict;
  return NAMES_A_STEP.test(reason) ? toastSentence(reason, failure) : failure;
}
