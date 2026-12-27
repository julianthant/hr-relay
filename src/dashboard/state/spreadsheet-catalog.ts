import { ERROR_CATALOG } from '../../models/failures/error-catalog.js';
import type { WorkbookCompatibility, WorkbookLibraryEntry } from '../../models/dashboard/workbook-library.js';
import type { WorkbookType } from '../../models/dashboard/workbooks.js';
import { beginRead, libraryRead } from './spreadsheet-demand.js';
import { publishLibrary, type CatalogRead, type CatalogRefresh, type SpreadsheetLibrary } from './spreadsheet-library.js';

type CatalogReads = readonly [PromiseSettledResult<CatalogRead>, PromiseSettledResult<WorkbookCompatibility>];

function assertCatalogCompatibility(catalog: readonly WorkbookLibraryEntry[], compatibility: WorkbookCompatibility): void {
  const local = catalog.filter(entry => entry.state.origin.kind === 'local' && !entry.state.removed);
  if (compatibility.libraries.length !== local.length || compatibility.libraries.some(library =>
    local.find(entry => entry.libraryId === library.libraryId)?.version !== library.version))
    throw new Error('WORKBOOK_COMPATIBILITY_CATALOG_MISMATCH');
}

export function readCatalog(library: SpreadsheetLibrary, force = false, passive = true): Promise<CatalogRead> {
  if (library.catalogRead && (passive && library.passive.raw || !force && !library.passive.raw)) return library.catalogRead;
  const group = beginRead(library, 'raw', passive);
  const read: Promise<CatalogRead> = libraryRead(group, signal => library.client.workbookCatalog(signal)).then(catalog => {
    if (library.catalogRead === read) {
      library.passive.raw = undefined;
      publishLibrary(library, { catalog, catalogReadFailed: false });
    }
    return { state: 'ready' as const, catalog };
  }, (error: unknown) => {
    if (library.catalogRead === read) {
      library.passive.raw = undefined;
      library.catalogRead = undefined;
      publishLibrary(library, { catalogReadFailed: true });
    }
    return { state: 'failed' as const, error };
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
    const mappingFieldIds = compatibility.workflows.flatMap(workflow => workflow.requiredWorkbookFields);
    publishLibrary(library, { compatibility, mappingFieldIds, ...settled });
    return { state: 'ready', catalog, types };
  } catch (error) {
    publishLibrary(library, { ...settled, catalogError: ERROR_CATALOG.DASHBOARD_READ_FAILED.text });
    return { state: 'failed', error, types };
  }
}

async function requestCatalog(library: SpreadsheetLibrary, force: boolean, passive: boolean): Promise<CatalogRefresh | undefined> {
  const group = beginRead(library, 'full', passive);
  const { client } = library, request = ++library.catalogRequest;
  const cold = passive && !library.snapshot.mappingFieldIds && !library.snapshot.catalogError;
  publishLibrary(library, { catalogLoading: cold || library.snapshot.catalogLoading, catalogRefreshing: true, catalogError: '', compatibility: undefined });
  const [catalogRead, compatibilityRead, typesRead] = await Promise.allSettled([
    readCatalog(library, force, passive),
    libraryRead(group, signal => client.workbookCompatibility(signal)),
    libraryRead(group, signal => client.workbookTypes(signal)),
  ]);
  if (request !== library.catalogRequest) return undefined;
  library.passive.full = undefined;
  return settleCatalog(library, [catalogRead, compatibilityRead], typesRead.status === 'fulfilled' ? typesRead.value : undefined);
}

export function refreshCatalog(library: SpreadsheetLibrary, force = true, passive = false): Promise<CatalogRefresh | undefined> {
  const refresh: Promise<CatalogRefresh | undefined> = requestCatalog(library, force, passive).finally(() => { if (library.pendingCatalog === refresh) library.pendingCatalog = undefined; });
  library.pendingCatalog = refresh;
  return refresh;
}

export function loadCatalog(library: SpreadsheetLibrary, passive = false): Promise<CatalogRefresh | undefined> | undefined {
  const { pendingCatalog, snapshot } = library;
  if (pendingCatalog) return passive || !library.passive.full ? pendingCatalog : refreshCatalog(library);
  if (snapshot.compatibility === undefined || snapshot.typesError) return refreshCatalog(library, Boolean(snapshot.catalogError), passive);
  return undefined;
}
