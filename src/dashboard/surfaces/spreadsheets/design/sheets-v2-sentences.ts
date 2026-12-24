import { toastSentence } from '../../../ds/primitives/toast-model.js';
import { ERROR_CATALOG } from '../../../../models/failures/error-catalog.js';

const SYNC_SENTENCES: Partial<Record<string, (name: string) => string>> = {
  WORKBOOK_SYNC_IMPORT_FAILED: name => `${name} is not a workbook, relink it`,
  WORKBOOK_METADATA_UNSUPPORTED: name => `Save ${name} as plain values, then sync`,
  WORKBOOK_VERSION_CONFLICT: name => `${name} changed, sync it again`,
  WORKBOOK_SYNC_LAYOUT_CHANGED: name => `Restore the columns of ${name}, then sync`,
  WORKBOOK_SYNC_CONTEXT_CHANGED: name => `Settings changed, sync ${name} again`,
  WORKBOOK_SYNC_LINK_REQUIRED: name => `Link ${name} to SharePoint before syncing`,
  WORKBOOK_SYNC_NOT_APPLIED: name => `Could not apply ${name}, sync it again`,
  SHAREPOINT_SIGN_IN_FAILED: name => `SharePoint sign-in failed, sync ${name} again`,
  SHAREPOINT_LINK_UNSUPPORTED: name => `Give ${name} a direct link, then sync`,
  SHAREPOINT_DOWNLOAD_FAILED: name => `Could not download ${name}, sync it again`,
  SHAREPOINT_DOWNLOAD_TOO_LARGE: name => `${name} is over 20 MB, shrink it`,
};
export const syncFailureSentence = (name: string, code: string | null | undefined): string =>
  SYNC_SENTENCES[code ?? '']?.(name) ?? `Could not sync ${name}, try again`;

const NAMES_A_STEP = /^(?:Wait|Open|Save) |, (?:try again|reopen)/u;
export function refusalSentence(reason: string, { conflict, failure }: { conflict: string; failure: string }): string {
  if (reason === ERROR_CATALOG.WORKBOOK_VERSION_CONFLICT.text) return conflict;
  return NAMES_A_STEP.test(reason) ? toastSentence(reason, failure) : failure;
}
