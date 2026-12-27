import { publishLibrary, type SpreadsheetLibrary } from './spreadsheet-library.js';

type Demand = keyof SpreadsheetLibrary['passive'];
type Group = Set<AbortController>;

function retireRead(library: SpreadsheetLibrary, kind: Demand) {
  const group = library.passive[kind];
  if (!group) return false;
  library.passive[kind] = undefined;
  if (kind === 'list') {
    library.listing++;
    library.pendingList = undefined;
  } else if (kind === 'full') {
    library.catalogRequest++;
    library.pendingCatalog = undefined;
  } else library.catalogRead = undefined;
  for (const controller of group) controller.abort();
  return true;
}

export function beginRead(library: SpreadsheetLibrary, kind: Demand, passive: boolean) {
  retireRead(library, kind);
  const group = passive ? new Set<AbortController>() : undefined;
  library.passive[kind] = group;
  return group;
}

export async function libraryRead<T>(group: Group | undefined, query: (signal?: AbortSignal) => Promise<T>) {
  if (!group) return query();
  const controller = new AbortController();
  group.add(controller);
  try { return await query(controller.signal); }
  finally {
    group.delete(controller);
    controller.abort();
  }
}

function releaseUnused(library: SpreadsheetLibrary) {
  const demand = new Set(library.consumers.values());
  const list = !demand.has('list') && retireRead(library, 'list');
  const full = !demand.has('full') && retireRead(library, 'full');
  if (!demand.has('raw') && !demand.has('full')) retireRead(library, 'raw');
  if (list || full) publishLibrary(library, {
    ...list && { loading: false, refreshing: false },
    ...full && { catalogLoading: false, catalogRefreshing: false },
  });
}

export function watchLibrary(library: SpreadsheetLibrary, kind: Demand, start: () => void) {
  const owner = new AbortController();
  library.consumers.set(owner, kind);
  const release = (immediate = false) => {
    if (!library.consumers.delete(owner)) return;
    owner.abort();
    if (immediate) releaseUnused(library);
    else queueMicrotask(() => releaseUnused(library));
  };
  window.addEventListener('pagehide', event => {
    if (!event.persisted) release(true);
  }, { signal: owner.signal });
  void Promise.resolve().then(() => {
    if (!owner.signal.aborted) start();
  });
  return release;
}

export function discardReads(library: SpreadsheetLibrary) {
  for (const owner of library.consumers.keys()) owner.abort();
  library.consumers.clear();
  releaseUnused(library);
}
