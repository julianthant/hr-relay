import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { WorkbookLibraryAction, WorkbookLibraryActionResult, WorkbookLibraryEntry } from '../../models/dashboard/workbook-library.js';
import type { WorkbookType } from '../../models/dashboard/workbooks.js';
import type { EditableWorkbook } from '../../rules/spreadsheets/workbook-io.js';
import { observeVisibleRead } from '../lib/visible-read.js';
import { useDashboardClient, useDashboardCommandBinding } from './client-context-model.js';
import { loadCatalog, readCatalog, refreshCatalog } from './spreadsheet-catalog.js';
import { addLibrary, changeLibrary, saveType, settleLibrary, type LibraryChangeResult } from './spreadsheet-changes.js';
import { closeFile, discardFiles, listFiles, markFileRegistered, openFile, readFileVersion } from './spreadsheet-files.js';
import { createSpreadsheetLibrary, draftKey, resetLibraryReads, revisionMatches, showDraft, stepDraft, type OriginStatus, type SpreadsheetLibrary, type WorkbookLibraryQueries } from './spreadsheet-library.js';
import { copyMapping, reconcileSave, saveFile } from './spreadsheet-save.js';

export type { LibraryChangeResult } from './spreadsheet-changes.js';

type CloneRequest = Parameters<WorkbookLibraryQueries['workbookClone']>[1];
type SharePointImport = Extract<Parameters<WorkbookLibraryQueries['workbookImport']>[0], { source: 'sharepoint' }>;

async function mappingReady(library: SpreadsheetLibrary, id: string, canEdit: () => boolean) {
  const key = draftKey(library, id), draft = library.drafts.get(key);
  const { readAuthority, listing } = library;
  const pending = library.pendingList;
  if (pending && draft?.phase !== 'unconfirmed') await pending.result;
  return () => {
    if (!canEdit() || library.readAuthority !== readAuthority || draftKey(library, id) !== key || library.drafts.get(key) !== draft || !draft?.opened) return false;
    if (draft.phase === 'unconfirmed') return true;
    return library.readReady && library.listing === listing && library.listSettled === listing && !library.snapshot.error && revisionMatches(library, draft.opened);
  };
}

function libraryReads(library: SpreadsheetLibrary) {
  return {
    subscribe(this: void, listener: () => void) {
      library.listeners.add(listener);
      return () => {
        library.listeners.delete(listener);
      };
    },

    snapshot: () => library.snapshot,
    readAuthority: () => library.readAuthority,
    key: (id: string) => draftKey(library, id),
    pendingChange: (id: string) => library.libraryIntents.get(id)?.change.kind,
    draft: (id: string | null) => id === null ? undefined : library.drafts.get(draftKey(library, id)),
    setReadAuthority: (authority: object) => resetLibraryReads(library, authority),
    refreshCatalog: () => refreshCatalog(library),
    loadCatalog: (view?: AbortController) => loadCatalog(library, view),
    loadCatalogOnly: (signal: AbortSignal) => readCatalog(library, signal),
    list: () => listFiles(library),
    observeList() {
      const settled = library.listSettled, authority = library.readAuthority;
      return observeVisibleRead(view => library.listSettled === settled && library.readAuthority === authority ? listFiles(library, view) : undefined);
    },
    readVersion: (libraryId: string, version: number) => readFileVersion(library, libraryId, version),
  };
}

function libraryChanges(library: SpreadsheetLibrary) {
  const { client } = library;
  return {
    saveType: (type: WorkbookType) => saveType(library, type),
    settleLibrary: (libraryId: string, record?: WorkbookLibraryActionResult) => settleLibrary(library, libraryId, record),
    changeLibrary: (entry: WorkbookLibraryEntry, change: WorkbookLibraryAction['change']) => changeLibrary(library, entry, change),
    cloneLibrary: (libraryId: string, request: CloneRequest) => addLibrary(library, () => client.workbookClone(libraryId, request)),
    importSharePoint: (request: SharePointImport) => addLibrary(library, () => client.workbookImport(request)),
    importLocal: (importId: string, workbook: EditableWorkbook, tags: readonly string[]) => addLibrary(library, () => client.workbookImport({ importId, workbook, tags: [...tags] })),
    async copyMapping(id: string, worksheetId: string, canEdit?: () => boolean): Promise<LibraryChangeResult> {
      if (canEdit && !(await mappingReady(library, id, canEdit))()) return { state: 'refused', message: 'The library changed, reopen this spreadsheet' };
      return copyMapping(library, id, worksheetId);
    },
  };
}

function libraryFiles(library: SpreadsheetLibrary) {
  return {
    open: (id: string | null, view?: AbortController) => openFile(library, id, view),
    close(id: string) {
      const opened = library.drafts.get(draftKey(library, id))?.opened;
      const closed = closeFile(library, id);
      if (closed && opened && (library.listSettled !== library.listing || library.snapshot.error || !revisionMatches(library, opened))) {
        void listFiles(library, undefined, library.conflicts.has(opened));
      }
      return closed;
    },
    discard: () => discardFiles(library),
    markRegistered: (id: string, version: number, status: OriginStatus) => markFileRegistered(library, id, version, status),
    create(document: EditableWorkbook) {
      const key = crypto.randomUUID();
      showDraft(library, key, stepDraft(library, key, { type: 'created', document }));
      return key;
    },
    change(id: string, document: EditableWorkbook, dirty: boolean) {
      const key = draftKey(library, id);
      showDraft(library, key, stepDraft(library, key, { type: 'changed', document, dirty }));
    },
    async save(id: string, document: EditableWorkbook, canEdit?: () => boolean): ReturnType<typeof saveFile> {
      if (canEdit && !(await mappingReady(library, id, canEdit))()) return { state: 'refused', reason: 'The library changed, reopen this spreadsheet' };
      return saveFile(library, id, document);
    },
    reconcileSave: (id: string, canEdit: () => boolean) => reconcileSave(library, id, canEdit),
  };
}

export function createSpreadsheetWiringAdapter(client: WorkbookLibraryQueries) {
  const library = createSpreadsheetLibrary(client);
  return { ...libraryReads(library), ...libraryChanges(library), ...libraryFiles(library) };
}

const sessions = new WeakMap<WorkbookLibraryQueries, ReturnType<typeof createSpreadsheetWiringAdapter>>();
export function useWorkbookSession(client: WorkbookLibraryQueries, authority?: object) {
  const adapter = useMemo(() => {
    let value = sessions.get(client);
    if (value === undefined) { value = createSpreadsheetWiringAdapter(client); sessions.set(client, value); }
    return value;
  }, [client]);
  if (authority !== undefined) adapter.setReadAuthority(authority);
  return adapter;
}

type LibraryDemand = { showCatalog?: boolean; loadList?: boolean; pauseWhenHidden?: boolean };

function readForView(pauseWhenHidden: boolean, read: (view?: AbortController) => Promise<unknown> | undefined) {
  if (pauseWhenHidden) return observeVisibleRead(read);
  void read();
  return undefined;
}

function observeCatalog(adapter: ReturnType<typeof createSpreadsheetWiringAdapter>, pauseWhenHidden: boolean) {
  if (pauseWhenHidden) return observeVisibleRead(adapter.loadCatalog);
  const view = new AbortController();
  void adapter.loadCatalog(view);
  return () => view.abort();
}

export function useSpreadsheetWiringAdapter(enabled: boolean, selectedId: string | null,
  { showCatalog = false, loadList = true, pauseWhenHidden = false }: LibraryDemand = {}) {
  const client = useDashboardClient();
  const authority = useDashboardCommandBinding()?.authority.epoch;
  const adapter = useWorkbookSession(client, authority);
  const snapshot = useSyncExternalStore(adapter.subscribe, adapter.snapshot, adapter.snapshot);
  useEffect(() => {
    if (!enabled || !loadList) return;
    if (pauseWhenHidden) return adapter.observeList();
    void adapter.list();
  }, [adapter, enabled, loadList, authority, pauseWhenHidden]);
  useEffect(() => {
    if (enabled && showCatalog) return observeCatalog(adapter, pauseWhenHidden);
  }, [adapter, enabled, showCatalog, authority, pauseWhenHidden]);
  useEffect(() => {
    if (enabled && selectedId !== null) return readForView(pauseWhenHidden, view => adapter.open(selectedId, view));
  }, [adapter, enabled, selectedId, authority, pauseWhenHidden]);
  return { ...snapshot, adapter, key: selectedId === null ? null : adapter.key(selectedId), draft: adapter.draft(selectedId) };
}
