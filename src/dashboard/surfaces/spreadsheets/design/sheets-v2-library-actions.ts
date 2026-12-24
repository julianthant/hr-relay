import { ERROR_CATALOG } from '../../../../models/failures/error-catalog.js';
import { useState } from 'react';
import { changesUnavailable, writeLibrary, writeTags } from './sheets-v2-writes.js';
import type { LibraryChangeResult } from '../../../state/spreadsheet-wiring-adapter.js';
import type { WorkbookLibraryAction } from '../../../../models/dashboard/workbook-library.js';
import type { Sheet } from './sheets-v2-model.js';
import type { DialogKind } from './sheets-v2-dialogs.js';
import type { MenuAction } from './sheets-v2-ui.js';
import type { Adapter, SheetNavigation, SheetToasts } from './sheets-v2-library-model.js';

type Edit = WorkbookLibraryAction['change'];

function reportChange({ added, failed }: SheetToasts, result: LibraryChangeResult, { done, failure }: { done?: string; failure: string }) {
  if (result.state === 'confirmed') {
    if (done) added(done);
    return true;
  }
  if (result.state === 'refused') failed(failure, result.message, failure);
  else if (result.state === 'uncertain') failed('Not confirmed yet', result.message, 'sheets-pending');
  else added('Change recorded', result.message, 'sheets-recorded');
  return false;
}

export function useLibraryActions(adapter: Adapter, sheets: readonly Sheet[], { setOpenId, access: { readOnly, canChange } }: SheetNavigation, toasts: SheetToasts) {
  const [dialog, setDialog] = useState<{ kind: DialogKind; id: string }>();
  if (readOnly && dialog) setDialog(undefined);
  const send = (id: string, edit: Edit): Promise<LibraryChangeResult> =>
    canChange() ? writeLibrary(adapter, id, edit, canChange) : Promise.resolve(changesUnavailable);
  const change = async (id: string, edit: Edit, done?: string, failure = "Could not save the change") =>
    reportChange(toasts, await send(id, edit), { done, failure });
  const submit = async (id: string, edit: Edit, { done, after }: { done?: string; after?: () => void } = {}) => {
    const result = await send(id, edit);
    if (result.state === 'refused') return result.message;
    if (reportChange(toasts, result, { done, failure: "Could not save the change" })) after?.();
    return undefined;
  };
  const setTags = async (id: string, tags: readonly string[]) => {
    const result = canChange() ? await writeTags(adapter, id, { tags, canEdit: canChange }) : changesUnavailable;
    if (result && result.state !== 'recorded') reportChange(toasts, result, { failure: "Could not save the tags" });
  };
  const menu = (id: string, action: MenuAction) => {
    const sheet = sheets.find(item => item.id === id);
    if (!sheet) return;
    if (action === 'sync') void change(id, { kind: 'sync' }, `Synced ${sheet.name}`, `Could not sync ${sheet.name}`);
    else if (action === 'pin') void change(id, { kind: sheet.pinned ? 'unpin' : 'pin' });
    else setDialog({ kind: action, id });
  };
  const target = sheets.find(sheet => sheet.id === dialog?.id);
  const dialogActions = (target: Sheet) => ({
    rename: async (name: string) => {
      const refusal = await submit(target.id, { kind: 'rename', name });
      return refusal === ERROR_CATALOG.WORKBOOK_VERSION_CONFLICT.text ? 'Changed elsewhere, reopen it to rename' : refusal;
    },
    clone: async (name: string) => {
      if (!canChange()) return changesUnavailable.message;
      const result = await adapter.cloneLibrary(target.id, { name });
      if (result.state !== 'confirmed') return result.message;
      toasts.added(`Cloned ${target.name}`);
      return undefined;
    },
    link: (url: string) => submit(target.id, { kind: 'link', url }, { done: `Linked ${target.name}` }),
    remove: () => submit(target.id, { kind: 'remove' }, { after: () => setOpenId(current => current === target.id ? null : current) }),
  });
  return { menu, tags: (id: string, tags: readonly string[]) => void setTags(id, tags),
    dialog: !readOnly && dialog && target && { kind: dialog.kind, sheet: target, actions: dialogActions(target), onClose: () => setDialog(current => current === dialog ? undefined : current) } };
}
