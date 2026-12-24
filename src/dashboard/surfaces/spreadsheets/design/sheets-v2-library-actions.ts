import { ERROR_CATALOG } from '../../../../models/failures/error-catalog.js';
import { useState } from 'react';
import { changesUnavailable, writeLibrary, writeTags } from './sheets-v2-writes.js';
import type { LibraryChangeResult } from '../../../state/spreadsheet-wiring-adapter.js';
import type { WorkbookLibraryAction } from '../../../../models/dashboard/workbook-library.js';
import { refusalSentence, syncFailureSentence, type Sheet } from './sheets-v2-model.js';
import type { DialogKind } from './sheets-v2-dialogs.js';
import type { MenuAction } from './sheets-v2-ui.js';
import type { Adapter, SheetNavigation, SheetToasts } from './sheets-v2-library-model.js';

type Edit = WorkbookLibraryAction['change'];

type Report = Readonly<{ id: string; done?: string; failure: string; name?: string }>;

function reportChange({ added, failed, unclear }: SheetToasts & { unclear: (id: string, known: boolean) => void }, result: LibraryChangeResult, { id, done, failure, name }: Report) {
  unclear(id, result.state !== 'uncertain');
  if (result.state === 'confirmed') {
    if (done) added(done, { name });
    return true;
  }
  if (result.state === 'refused') failed(failure, { name, key: failure });
  else if (result.state === 'recorded') added('Change recorded, then the library changed', { key: 'sheets-recorded' });
  return false;
}

const changeFailure = (result: LibraryChangeResult, failure: string) =>
  'message' in result ? refusalSentence(result.message, { conflict: 'Changed elsewhere, try again', failure }) : failure;

type DialogDeps = Readonly<{ adapter: Adapter; toasts: SheetToasts; canChange: () => boolean; setOpenId: SheetNavigation['setOpenId'];
  submit: (id: string, edit: Edit, after?: { done?: string; name?: string; after?: () => void }) => Promise<string | undefined> }>;

function dialogActions({ id, name: shown }: Sheet, { adapter, toasts, canChange, setOpenId, submit }: DialogDeps) {
  return {
    rename: async (name: string) => {
      const refusal = await submit(id, { kind: 'rename', name });
      return refusal === ERROR_CATALOG.WORKBOOK_VERSION_CONFLICT.text ? 'Changed elsewhere, reopen it to rename' : refusal;
    },
    clone: async (name: string) => {
      if (!canChange()) return changesUnavailable.message;
      const result = await adapter.cloneLibrary(id, { name });
      if (result.state !== 'confirmed') return result.message;
      toasts.added(`Cloned ${shown}`, { name: shown });
      return undefined;
    },
    link: (url: string) => submit(id, { kind: 'link', url }, { done: `Linked ${shown}`, name: shown }),
    remove: () => submit(id, { kind: 'remove' }, { after: () => setOpenId(current => current === id ? null : current) }),
  };
}

type LibraryNavigation = SheetNavigation & { pending: readonly string[] };

export function useLibraryActions(adapter: Adapter, sheets: readonly Sheet[], { setOpenId, access: { readOnly, canChange }, pending }: LibraryNavigation, sheetToasts: SheetToasts) {
  const [unclearIds, setUnclearIds] = useState<ReadonlySet<string>>(() => new Set(pending));
  const toasts = { ...sheetToasts, unclear: (id: string, known: boolean) => setUnclearIds(held => new Set([...held].filter(item => item !== id).concat(known ? [] : [id]))) };
  const [dialog, setDialog] = useState<{ kind: DialogKind; id: string }>();
  if (readOnly && dialog) setDialog(undefined);
  const send = (id: string, edit: Edit): Promise<LibraryChangeResult> =>
    canChange() ? writeLibrary(adapter, id, edit, canChange) : Promise.resolve(changesUnavailable);
  const change = async (id: string, edit: Edit) => {
    const result = await send(id, edit);
    return reportChange(toasts, result, { id, failure: changeFailure(result, 'Could not save the change, try again') });
  };
  const sync = async ({ id, name }: Sheet) => {
    const result = await send(id, { kind: 'sync' });
    const sentence = syncFailureSentence(name, 'code' in result ? result.code : undefined);
    const failure = result.state === 'refused' && result.code === undefined ? changeFailure(result, sentence) : sentence;
    reportChange(toasts, result, { id, name, done: `Synced ${name}`, failure });
  };
  const recheck = async (id: string) => reportChange(toasts, await adapter.settleLibrary(id), { id, done: 'Change confirmed', failure: 'The change was not saved, make it again' });
  const submit = async (id: string, edit: Edit, { done, name, after }: { done?: string; name?: string; after?: () => void } = {}) => {
    const result = await send(id, edit);
    if (result.state === 'refused') return result.message;
    if (reportChange(toasts, result, { id, done, name, failure: "Could not save the change" })) after?.();
    return undefined;
  };
  const setTags = async (id: string, tags: readonly string[]) => {
    const result = canChange() ? await writeTags(adapter, id, { tags, canEdit: canChange }) : changesUnavailable;
    if (result && result.state !== 'recorded') reportChange(toasts, result, { id, failure: changeFailure(result, 'Could not save the tags, try again') });
  };
  const menu = (id: string, action: MenuAction) => {
    const sheet = sheets.find(item => item.id === id);
    if (!sheet) return;
    if (action === 'sync') void sync(sheet);
    else if (action === 'pin') void change(id, { kind: sheet.pinned ? 'unpin' : 'pin' });
    else setDialog({ kind: action, id });
  };
  const target = sheets.find(sheet => sheet.id === dialog?.id);
  const unconfirmed = sheets.filter(sheet => unclearIds.has(sheet.id) && pending.includes(sheet.id));
  return { menu, unconfirmed, recheck: (id: string) => void recheck(id), tags: (id: string, tags: readonly string[]) => void setTags(id, tags),
    dialog: !readOnly && dialog && target && { kind: dialog.kind, sheet: target, actions: dialogActions(target, { adapter, toasts, canChange, setOpenId, submit }),
      onClose: () => setDialog(current => current === dialog ? undefined : current) } };
}
