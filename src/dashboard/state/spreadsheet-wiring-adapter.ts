import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { WorkbookLibraryAction, WorkbookLibraryActionResult, WorkbookLibraryEntry } from '../../models/dashboard/workbook-library.js';
import type { WorkbookType } from '../../models/dashboard/workbooks.js';
import type { EditableWorkbook } from '../../rules/spreadsheets/workbook-io.js';
import { useDashboardClient, useDashboardCommandBinding } from './client-context-model.js';
import { loadCatalog, readCatalog, refreshCatalog } from './spreadsheet-catalog.js';
import { addLibrary, changeLibrary, saveType, settleLibrary } from './spreadsheet-changes.js';
import { watchLibrary } from './spreadsheet-demand.js';
import { closeFile, discardFiles, listFiles, markFileRegistered, openFile, openPanel, prepareMapping, readFileVersion, releasePanel } from './spreadsheet-files.js';
import { createSpreadsheetLibrary, draftKey, resetLibraryReads, showDraft, stepDraft, type OriginStatus, type SpreadsheetLibrary, type WorkbookLibraryQueries } from './spreadsheet-library.js';
import { copyMapping, reconcileSave, saveFile } from './spreadsheet-save.js';

export type { LibraryChangeResult } from './spreadsheet-changes.js';

type CloneRequest = Parameters<WorkbookLibraryQueries['workbookClone']>[1];
type SharePointImport = Extract<Parameters<WorkbookLibraryQueries['workbookImport']>[0], { source: 'sharepoint' }>;

function libraryReads(library: SpreadsheetLibrary) {
  return {
    subscribe(this: void, listener: () => void) {
      library.listeners.add(listener);
      return () => {
        library.listeners.delete(listener);
      };
    },

    snapshot: () => library.snapshot,
    key: (id: string) => draftKey(library, id),
    draft: (id: string | null) => id === null ? undefined : library.drafts.get(draftKey(library, id)),
    setReadAuthority: (authority: object) => resetLibraryReads(library, authority),
    refreshCatalog: (expected?: SpreadsheetLibrary['snapshot']) => {
      if (expected && (expected !== library.snapshot || ![...library.consumers.values()].includes('full'))) return Promise.resolve(undefined);
      return refreshCatalog(library);
    },
    loadCatalog: () => loadCatalog(library),
    watchCatalogOnly: () => watchLibrary(library, 'raw', () => void readCatalog(library)),
    watchCatalog: () => watchLibrary(library, 'full', () => void loadCatalog(library, true)),
    watchList: () => watchLibrary(library, 'list', () => void listFiles(library, 'passive')),
    ownsPanel: (owner: object) => library.panelOpen?.owner === owner,
    prepareMapping: (id: string) => prepareMapping(library, id),
    list: () => listFiles(library, 'command'),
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
    copyMapping: (id: string, worksheetId: string) => copyMapping(library, id, worksheetId),
  };
}

function libraryFiles(library: SpreadsheetLibrary) {
  return {
    openPanel: (id: string, owner: object) => openPanel(library, id, owner),
    releasePanel: (owner: object) => releasePanel(library, owner),
    open: (id: string | null) => openFile(library, id),
    close: (id: string) => closeFile(library, id),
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
    save: (id: string, document: EditableWorkbook) => saveFile(library, id, document),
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

export function useSpreadsheetWiringAdapter(enabled: boolean, selectedId: string | null, showCatalog = false, loadList = true) {
  const client = useDashboardClient();
  const authority = useDashboardCommandBinding()?.authority.epoch;
  const adapter = useWorkbookSession(client, authority);
  const snapshot = useSyncExternalStore(adapter.subscribe, adapter.snapshot, adapter.snapshot);
  useEffect(() => enabled && loadList ? adapter.watchList() : undefined, [adapter, enabled, loadList, authority]);
  useEffect(() => enabled && showCatalog ? adapter.watchCatalog() : undefined, [adapter, enabled, showCatalog, authority]);
  const owner = useMemo(() => ({ adapter, enabled, selectedId, authority }), [adapter, enabled, selectedId, authority]);
  const panel = useRef(owner);
  panel.current = owner;
  const currentPanel = () => panel.current === owner && adapter.ownsPanel(owner);
  useEffect(() => {
    if (!enabled) return;
    if (selectedId === null) {
      void adapter.open(null);
      return;
    }
    void adapter.openPanel(selectedId, owner);
    return () => {
      adapter.releasePanel(owner);
    };
  }, [adapter, enabled, selectedId, authority, owner]);
  const retryOpen = () => {
    if (currentPanel() && selectedId !== null && snapshot.openFailure?.id === selectedId && adapter.snapshot().openFailure === snapshot.openFailure) {
      void adapter.openPanel(selectedId, owner);
    }
  };
  return { ...snapshot, adapter, currentPanel, retryOpen, key: selectedId === null ? null : adapter.key(selectedId), draft: adapter.draft(selectedId) };
}
