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

function retainCatalog(library: SpreadsheetLibrary, read: Promise<CatalogRead>, result: CatalogRead) {
  library.catalogRead = result.state === 'ready' ? read : undefined;
  publishLibrary(library, result.state === 'ready' ? { catalog: result.catalog, catalogReadFailed: false } : { catalogReadFailed: true });
}

export function readCatalog(library: SpreadsheetLibrary, force = false): Promise<CatalogRead> {
  if (!force && library.catalogRead !== undefined) return library.catalogRead;
  const read = fetchCatalog(library).then(result => {
    if (library.catalogRead === read) retainCatalog(library, read, result);
    return result;
  });
  library.catalogRead = read;
  if (library.snapshot.catalogReadFailed) publishLibrary(library, { catalogReadFailed: false });
  return read;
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
    if (catalog !== library.snapshot.catalog) assertCatalogCompatibility(library.snapshot.catalog, compatibility);
    const mappingFieldIds = compatibility.workflows.flatMap(workflow => workflow.requiredWorkbookFields);
    publishLibrary(library, { compatibility, mappingFieldIds, ...settled });
    return { state: 'ready', catalog, types };
  } catch (error) {
    publishLibrary(library, { ...settled, catalogError: ERROR_CATALOG.DASHBOARD_READ_FAILED.text });
    return { state: 'failed', error, types };
  }
}

function passiveCatalog(library: SpreadsheetLibrary, force: boolean, signal: AbortSignal) {
  return (!force && library.catalogRead) || fetchCatalog(library, signal);
}

async function requestCatalog(library: SpreadsheetLibrary, force: boolean, signal?: AbortSignal): Promise<CatalogRefresh | undefined> {
  const { client, catalogRead: previous } = library, request = ++library.catalogRequest;
  publishLibrary(library, { catalogRefreshing: true, catalogError: '', compatibility: undefined });
  const read = signal ? passiveCatalog(library, force, signal) : readCatalog(library, force);
  const [catalogRead, compatibilityRead, typesRead] = await Promise.allSettled([
    read, (async () => signal ? client.workbookCompatibility(signal) : client.workbookCompatibility())(),
    (async () => signal ? client.workbookTypes(signal) : client.workbookTypes())(),
  ]);
  if (signal?.aborted || request !== library.catalogRequest) return undefined;
  if (signal && previous === library.catalogRead && catalogRead.status === 'fulfilled') retainCatalog(library, read, catalogRead.value);
  return settleCatalog(library, [catalogRead, compatibilityRead], typesRead.status === 'fulfilled' ? typesRead.value : undefined);
}

function startCatalog(library: SpreadsheetLibrary, force: boolean, view?: AbortController): Promise<CatalogRefresh | undefined> {
  library.pendingCatalog?.view?.abort();
  const result = requestCatalog(library, force, view?.signal).finally(() => {
    if (library.pendingCatalog?.result === result) library.pendingCatalog = undefined;
  });
  library.pendingCatalog = { result, view };
  return result;
}

export function refreshCatalog(library: SpreadsheetLibrary, force = true): Promise<CatalogRefresh | undefined> {
  return startCatalog(library, force);
}

export function loadCatalog(library: SpreadsheetLibrary, view?: AbortController): Promise<CatalogRefresh | undefined> | undefined {
  const { pendingCatalog: held, snapshot } = library;
  if (held && !held.view?.signal.aborted && (view || !held.view)) return held.result;
  if (snapshot.compatibility === undefined || snapshot.typesError) return startCatalog(library, Boolean(snapshot.catalogError), view);
  return undefined;
}
