import type { DashboardClient } from '../client/index.js';
import { DashboardClientError } from '../client/errors.js';
import { ERROR_CATALOG, ErrorCatalogCodeSchema } from '../../models/failures/error-catalog.js';
import type { SavedWorkbook, WorkbookSummary, WorkbookType } from '../../models/dashboard/workbooks.js';
import type { WorkbookCompatibility, WorkbookLibraryAction, WorkbookLibraryEntry } from '../../models/dashboard/workbook-library.js';
import { cellText } from '../../rules/spreadsheets/cell-text.js';
import type { EditableWorkbook } from '../../rules/spreadsheets/workbook-io.js';
import { NOT_MAPPED, spreadsheetEditorField, type RegisteredSpreadsheet } from '../surfaces/spreadsheets/spreadsheet-fields-model.js';
import { draftTransition, isDraftRefusal, type DraftEvent, type SpreadsheetDraft } from './spreadsheet-draft.js';

export type WorkbookLibraryQueries = Pick<DashboardClient, 'workbookList' | 'workbookOpen' | 'workbookCreate' | 'workbookSave' | 'workbookCopyMapping'
  | 'workbookCatalog' | 'workbookCompatibility' | 'workbookLibraryAction' | 'workbookLibraryActionStatus' | 'workbookTypes' | 'workbookPutType' | 'workbookClone' | 'workbookImport'>
  & Partial<Pick<DashboardClient, 'workbookSaveState'>>;
type LibrarySnapshot = { files: readonly RegisteredSpreadsheet[]; loading: boolean; refreshing: boolean; opening?: string; openError: string;
  openFailure?: { id: string; cause: unknown }; error: string;
  catalog: readonly WorkbookLibraryEntry[]; compatibility?: WorkbookCompatibility; types: readonly WorkbookType[]; typesError: string;
  mappingFieldIds?: readonly WorkbookCompatibility['workflows'][number]['requiredWorkbookFields'][number][];
  catalogLoading: boolean; catalogRefreshing: boolean; catalogError: string; catalogReadFailed: boolean;
  pendingLibraries: readonly string[]; pendingTypes: readonly WorkbookType[] };
export type CatalogRead = { state: 'ready'; catalog: readonly WorkbookLibraryEntry[] } | { state: 'failed'; error: unknown };
type CatalogDemand = { join: (signal?: AbortSignal) => void; retain: () => void; cancelPassive: () => void };
type CatalogFetch = CatalogDemand & { result: Promise<CatalogRead>; pending: boolean };
export type CatalogRefresh = CatalogRead & { readonly types: readonly WorkbookType[] | undefined };
export type OriginStatus = 'Attached' | 'Generated' | 'Updated';

type WorkbookRead<Result> = { result: Promise<Result>; view?: AbortController };

export interface SpreadsheetLibrary {
  readonly client: WorkbookLibraryQueries;
  readonly listeners: Set<() => void>;
  readonly drafts: Map<string, SpreadsheetDraft>;
  revisions?: Map<string, Pick<SavedWorkbook, 'createdAt' | 'version' | 'savedAt'>>;
  readonly aliases: Map<string, string>;
  readonly origins: Map<string, { version: number; status: OriginStatus }>;
  readonly libraryIntents: Map<string, WorkbookLibraryAction>;
  readonly typeIntents: Map<string, WorkbookType>;
  snapshot: LibrarySnapshot;
  readAuthority: object;
  readReady: boolean;
  listing: number;
  listSettled: number;
  listed: boolean;
  pendingList?: WorkbookRead<void>;
  opening: number;
  pendingOpen?: WorkbookRead<void> & { id: string | null; interrupt?: AbortController; outcome: PromiseWithResolvers<'finished' | 'replaced'> };
  catalogRequest: number;
  pendingCatalog?: CatalogDemand & { signal?: AbortSignal; result: Promise<CatalogRefresh | undefined> };
  catalogRead?: CatalogFetch;
}

const UNREAD: LibrarySnapshot = { files: [], loading: true, refreshing: false, openError: '', error: '', catalog: [], types: [], typesError: '',
  catalogLoading: true, catalogRefreshing: false, catalogError: '', catalogReadFailed: false, pendingLibraries: [], pendingTypes: [] };

export function createSpreadsheetLibrary(client: WorkbookLibraryQueries): SpreadsheetLibrary {
  return { client, listeners: new Set(), drafts: new Map(), aliases: new Map(), origins: new Map(), libraryIntents: new Map(), typeIntents: new Map(),
    snapshot: UNREAD, readAuthority: client, readReady: true, listing: 0, listSettled: 0, listed: false, opening: 0, catalogRequest: 0 };
}

function operatorReason(error: unknown): string | undefined {
  if (!(error instanceof DashboardClientError) || error.kind !== 'http') return undefined;
  const code = ErrorCatalogCodeSchema.safeParse(error.code);
  if (!code.success) return undefined;
  return ERROR_CATALOG[code.data].text;
}

export function refusedResult(error: unknown) {
  const code = error instanceof DashboardClientError ? ErrorCatalogCodeSchema.safeParse(error.code) : undefined;
  return { state: 'refused' as const, message: errorMessage(error), ...(code?.success ? { code: code.data } : {}) };
}

export const errorMessage = (error: unknown): string => operatorReason(error) ?? ERROR_CATALOG.INTERNAL_FAILURE.text;

export function unconfirmedMessage(sentence: string, error: unknown): string {
  const reason = operatorReason(error);
  return reason === undefined ? sentence : `${sentence} ${reason}`;
}

export function refusedRequest(error: unknown): error is DashboardClientError {
  return error instanceof DashboardClientError && error.kind === 'http' && error.status !== undefined && error.status >= 400 && error.status < 500;
}

export function libraryRow(id: string, document: EditableWorkbook, addedAt?: string, version?: number): RegisteredSpreadsheet {
  const rowCount = document.sheets.reduce((count, sheet) => count + sheet.rows.length - (sheet.headerRow ?? 1), 0);
  const sheets = document.sheets.map(sheet => {
    const header = sheet.rows[(sheet.headerRow ?? 1) - 1].cells;
    const mapping = sheet.columnBindings?.map((binding, column) => binding.fieldId
      ? spreadsheetEditorField(binding.fieldId, binding.sourceHeader || cellText(header[column])).label
      : NOT_MAPPED) ?? [];
    return { name: sheet.name, headerRow: sheet.sourceHeaderRow ?? sheet.headerRow ?? 1, columns: header.map(cellText), mapping, bindings: sheet.columnBindings };
  });
  return { id, name: document.name, typeId: 'local', addedAt, version, rowCount, status: version !== undefined && version > 1 ? 'Updated' : undefined, sheets };
}

export function summaryRow(id: string, summary: WorkbookSummary): RegisteredSpreadsheet {
  return { id, name: summary.name, typeId: 'local', addedAt: summary.createdAt, version: summary.version, rowCount: summary.rowCount, status: summary.version > 1 ? 'Updated' : undefined,
    sheets: summary.sheets.map(sheet => ({ name: sheet.name, headerRow: sheet.headerRow, columns: [...sheet.columns],
      mapping: sheet.columnBindings?.map((binding, column) => binding.fieldId
        ? spreadsheetEditorField(binding.fieldId, binding.sourceHeader || sheet.columns[column]).label
        : NOT_MAPPED) ?? [],
      bindings: sheet.columnBindings })) };
}

export function publishLibrary(library: SpreadsheetLibrary, patch: Partial<LibrarySnapshot> = {}): void {
  library.snapshot = { ...library.snapshot, ...patch };
  for (const listener of library.listeners) listener();
}

export const draftKey = ({ aliases }: SpreadsheetLibrary, id: string) => aliases.get(id) ?? id;

export function revisionMatches({ revisions }: SpreadsheetLibrary, opened: SavedWorkbook): boolean {
  if (!revisions) return true;
  const record = revisions.get(opened.libraryId);
  return record?.createdAt === opened.createdAt && record.version === opened.version && record.savedAt === opened.savedAt;
}

export function advanceRevision(library: SpreadsheetLibrary, listing: number, previous: SavedWorkbook | undefined, opened: SavedWorkbook): void {
  if (library.listing !== listing || library.listSettled !== listing || !previous || !revisionMatches(library, previous)) return;
  const { createdAt, version, savedAt } = opened;
  library.revisions?.set(opened.libraryId, { createdAt, version, savedAt });
}

export function withOrigin({ origins }: SpreadsheetLibrary, row: RegisteredSpreadsheet, libraryId: string): RegisteredSpreadsheet {
  const origin = origins.get(libraryId);
  return origin && origin.version === row.version ? { ...row, status: origin.status } : row;
}

export function draftRow(library: SpreadsheetLibrary, key: string, { document, opened }: SpreadsheetDraft): RegisteredSpreadsheet {
  return withOrigin(library, libraryRow(key, document, opened?.createdAt, opened?.version), opened?.libraryId ?? key);
}

export function showDraft(library: SpreadsheetLibrary, key: string, draft: SpreadsheetDraft): void {
  const row = draftRow(library, key, draft), { files } = library.snapshot;
  publishLibrary(library, { files: files.some(file => file.id === key) ? files.map(file => file.id === key ? row : file) : [row, ...files] });
}

export function moveDraft({ drafts }: SpreadsheetLibrary, key: string, event: DraftEvent): ReturnType<typeof draftTransition> {
  const next = draftTransition(drafts.get(key), event);
  if (isDraftRefusal(next)) return next;
  if (next === undefined) drafts.delete(key); else drafts.set(key, next);
  return next;
}

export function stepDraft(library: SpreadsheetLibrary, key: string, event: DraftEvent): SpreadsheetDraft {
  const next = moveDraft(library, key, event);
  if (next === undefined || isDraftRefusal(next)) throw new Error('SPREADSHEET_DRAFT_UNAVAILABLE');
  return next;
}

export function resetLibraryReads(library: SpreadsheetLibrary, authority: object): void {
  if (library.readAuthority === authority) return;
  library.readAuthority = authority;
  library.readReady = false;
  library.listed = false;
  library.revisions = undefined;
  library.listing++;
  library.opening++;
  library.pendingList?.view?.abort();
  library.pendingList = undefined;
  library.pendingOpen?.view?.abort();
  library.pendingOpen = undefined;
  library.catalogRequest++;
  library.pendingCatalog?.cancelPassive();
  library.pendingCatalog = undefined;
  library.catalogRead = undefined;

  for (const [key, draft] of library.drafts) if (draft.phase === 'saved') library.drafts.delete(key);
  library.snapshot = { ...UNREAD, pendingLibraries: [...library.libraryIntents.keys()], pendingTypes: [...library.typeIntents.values()] };
}
