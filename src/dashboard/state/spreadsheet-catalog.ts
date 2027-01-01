import { ERROR_CATALOG } from '../../models/failures/error-catalog.js';
import type { WorkbookCompatibility, WorkbookLibraryEntry } from '../../models/dashboard/workbook-library.js';
import type { WorkbookType } from '../../models/dashboard/workbooks.js';
import { publishLibrary, type CatalogRead, type CatalogRefresh, type SpreadsheetLibrary } from './spreadsheet-library.js';

type CatalogReads = readonly [PromiseSettledResult<CatalogRead>, PromiseSettledResult<WorkbookCompatibility>];

function assertCatalogCompatibility(catalog: readonly WorkbookLibraryEntry[], compatibility: WorkbookCompatibility): void {
  const local = catalog.filter(entry => entry.state.origin.kind === 'local' && !entry.state.removed);
  if (compatibility.libraries.length !== local.length || compatibility.libraries.some(library =>
    local.find(entry => entry.libraryId === library.libraryId)?.version !== library.version))
    throw new Error('WORKBOOK_COMPATIBILITY_CATALOG_MISMATCH');
}

async function fetchCatalog(library: SpreadsheetLibrary, signal?: AbortSignal): Promise<CatalogRead> {
  const { client } = library;
  try {
    const catalog = await (signal ? client.workbookCatalog(signal) : client.workbookCatalog());
    return { state: 'ready', catalog };
  } catch (error) { return { state: 'failed', error }; }
}

function catalogDemand(controller: AbortController | undefined, drop: () => void) {
  const consumers = new Map<AbortSignal, () => void>();
  let retained = controller === undefined;
  const release = () => {
    for (const [signal, leave] of consumers) signal.removeEventListener('abort', leave);
    consumers.clear();
  };
  const cancelPassive = () => {
    if (retained) return;
    release();
    drop();
    controller?.abort();
  };
  const retain = () => {
    retained = true;
    release();
  };
  const join = (signal?: AbortSignal) => {
    if (!signal) return retain();
    if (retained || consumers.has(signal)) return;
    const leave = () => {
      consumers.delete(signal);
      if (consumers.size === 0) cancelPassive();
    };
    consumers.set(signal, leave);
    if (signal.aborted) leave();
    else signal.addEventListener('abort', leave, { once: true });
  };
  return { join, retain, cancelPassive };
}

function startCatalogFetch(library: SpreadsheetLibrary, signal?: AbortSignal) {
  const controller = signal === undefined ? undefined : new AbortController();
  const demand = catalogDemand(controller, () => {
    if (library.catalogRead === owner) library.catalogRead = undefined;
  });
  const result = fetchCatalog(library, controller?.signal).then(settled => {
    owner.pending = false;
    if (library.catalogRead !== owner) return settled;
    if (settled.state === 'ready') publishLibrary(library, { catalog: settled.catalog, catalogReadFailed: false });
    else {
      demand.retain();
      library.catalogRead = undefined;
      publishLibrary(library, { catalogReadFailed: true });
    }
    return settled;
  });
  const owner = { result, pending: true, ...demand };
  library.catalogRead = owner;
  if (library.snapshot.catalogReadFailed) publishLibrary(library, { catalogReadFailed: false });
  return owner;
}

function acquireCatalog(library: SpreadsheetLibrary, force: boolean, signal?: AbortSignal) {
  if (force) library.catalogRead?.cancelPassive();
  const read = (!force && library.catalogRead) || startCatalogFetch(library, signal);
  read.join(signal);
  return read;
}

export function readCatalog(library: SpreadsheetLibrary, signal: AbortSignal): Promise<CatalogRead> {
  const read = acquireCatalog(library, false, signal);
  if (library.pendingCatalog) read.join(library.pendingCatalog.signal);
  return read.result.then(result => {
    if (!signal.aborted && result.state === 'ready') read.retain();
    return result;
  });
}

function checkedCatalog([catalogRead, compatibilityRead]: CatalogReads) {
  if (catalogRead.status === 'rejected') throw catalogRead.reason;
  if (catalogRead.value.state === 'failed') throw catalogRead.value.error;
  if (compatibilityRead.status === 'rejected') throw compatibilityRead.reason;
  const { catalog } = catalogRead.value, compatibility = compatibilityRead.value;
  assertCatalogCompatibility(catalog, compatibility);
  return { catalog, compatibility };
}

function settleCatalog(library: SpreadsheetLibrary, reads: CatalogReads, types: readonly WorkbookType[] | undefined): CatalogRefresh {
  const typesPatch = types === undefined ? { typesError: ERROR_CATALOG.DASHBOARD_READ_FAILED.text } : { types, typesError: '' };
  const settled = { ...typesPatch, catalogLoading: false, catalogRefreshing: false };
  try {
    const { catalog, compatibility } = checkedCatalog(reads);
    const mappingFieldIds = compatibility.workflows.flatMap(workflow => workflow.requiredWorkbookFields);
    publishLibrary(library, { compatibility, mappingFieldIds, ...settled });
    return { state: 'ready', catalog, types };
  } catch (error) {
    publishLibrary(library, { ...settled, catalogError: ERROR_CATALOG.DASHBOARD_READ_FAILED.text });
    return { state: 'failed', error, types };
  }
}

async function requestCatalog(library: SpreadsheetLibrary, force: boolean, signal?: AbortSignal): Promise<CatalogRefresh | undefined> {
  const { client } = library, request = ++library.catalogRequest;
  publishLibrary(library, { catalogRefreshing: true, catalogError: '', compatibility: undefined });
  const current = () => !signal?.aborted && request === library.catalogRequest;
  if (!current()) return undefined;
  let read = acquireCatalog(library, force, signal);
  const [initial, compatibilityRead, typesRead] = await Promise.allSettled([
    read.result, (async () => signal ? client.workbookCompatibility(signal) : client.workbookCompatibility())(),
    (async () => signal ? client.workbookTypes(signal) : client.workbookTypes())(),
  ]);
  let catalogRead = initial;
  while (current() && library.catalogRead && library.catalogRead !== read) {
    read = library.catalogRead;
    [catalogRead] = await Promise.allSettled([read.result]);
  }
  if (!current()) return undefined;
  read.retain();
  return settleCatalog(library, [catalogRead, compatibilityRead], typesRead.status === 'fulfilled' ? typesRead.value : undefined);
}

function startCatalog(library: SpreadsheetLibrary, force: boolean, view?: AbortController): Promise<CatalogRefresh | undefined> {
  library.pendingCatalog?.cancelPassive();
  const controller = view ? new AbortController() : undefined;
  const drop = () => { if (library.pendingCatalog === pending) library.pendingCatalog = undefined; };
  const demand = catalogDemand(controller, drop);
  const result = requestCatalog(library, force, controller?.signal).finally(() => {
    demand.retain();
    drop();
  });
  const pending = { result, signal: controller?.signal, ...demand };
  library.pendingCatalog = pending;
  demand.join(view?.signal);
  return result;
}

export function refreshCatalog(library: SpreadsheetLibrary, force = true): Promise<CatalogRefresh | undefined> {
  return startCatalog(library, force);
}

export function loadCatalog(library: SpreadsheetLibrary, view?: AbortController): Promise<CatalogRefresh | undefined> | undefined {
  const { pendingCatalog: held, snapshot } = library;
  if (held) {
    held.join(view?.signal);
    return held.result;
  }
  if (snapshot.compatibility === undefined || snapshot.typesError) {
    const force = Boolean(snapshot.catalogError) && library.catalogRead?.pending !== true;
    return startCatalog(library, force, view);
  }
  return undefined;
}
