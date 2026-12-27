import type { z } from "zod";
import {
  WorkbookImportResultSchema, SavedWorkbookWireSchema, WorkbookListWireSchema,
  WorkbookCreateRequestSchema, WorkbookSaveRequestSchema, WorkbookSaveStateSchema, WorkbookCopyMappingRequestSchema,
  encodeEditableWorkbook, decodeSavedWorkbook, type SavedWorkbook, type WorkbookSummary,
  WorkbookTypeSchema,
} from "../../../models/dashboard/workbooks.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { DashboardClientError, schemaError } from "../errors.js";
import type { DashboardTransport } from "../transport.js";
import { parseOrThrow } from "./query-parse.js";
import type { EditableWorkbook } from "../../../rules/spreadsheets/workbook-io.js";
import { WorkbookCloneRequestSchema, WorkbookLibraryImportRequestSchema, WorkbookLocalImportRequestSchema, WorkbookSharePointImportRequestSchema, workbookLocalImportLibraryId, WorkbookCompatibilitySchema, WorkbookLibraryCatalogSchema, WorkbookLibraryActionSchema, WorkbookLibraryActionResultSchema, WorkbookLibraryActionStatusSchema,
  type WorkbookLibraryEntry, type WorkbookLibraryAction, type WorkbookLibraryActionResult } from "../../../models/dashboard/workbook-library.js";

type WorkbookImport = (Omit<z.input<typeof WorkbookLocalImportRequestSchema>, 'workbook'> & { workbook: EditableWorkbook })
  | z.input<typeof WorkbookSharePointImportRequestSchema>;

export interface WorkbookLibraryQueries {
  workbookClone(libraryId: string, request: z.infer<typeof WorkbookCloneRequestSchema>): Promise<z.infer<typeof WorkbookImportResultSchema>>;
  workbookImport(request: WorkbookImport): Promise<z.infer<typeof WorkbookImportResultSchema>>;
  workbookCatalog(signal?: AbortSignal): Promise<readonly WorkbookLibraryEntry[]>;
  workbookCompatibility(signal?: AbortSignal): Promise<z.infer<typeof WorkbookCompatibilitySchema>>;
  workbookTypes(signal?: AbortSignal): Promise<readonly z.infer<typeof WorkbookTypeSchema>[]>;
  workbookPutType(type: z.infer<typeof WorkbookTypeSchema>): Promise<z.infer<typeof WorkbookTypeSchema>>;

  workbookLibraryAction(libraryId: string, action: WorkbookLibraryAction): Promise<WorkbookLibraryActionResult>;
  workbookLibraryActionStatus(libraryId: string, operationId: string): Promise<z.infer<typeof WorkbookLibraryActionStatusSchema>>;
  workbookList(signal?: AbortSignal): Promise<readonly WorkbookSummary[]>;
  workbookOpen(libraryId: string, panelSignal?: AbortSignal): Promise<SavedWorkbook>;
  workbookSaveState(libraryId: string): Promise<z.infer<typeof WorkbookSaveStateSchema>>;
  workbookCreate(workbook: unknown): Promise<SavedWorkbook>;
  workbookSave(libraryId: string, expectedVersion: number, workbook: unknown): Promise<SavedWorkbook>;
  workbookCopyMapping(libraryId: string, expectedVersion: number, worksheetId: string): Promise<SavedWorkbook>;
}

function encodeWorkbook(value: unknown) {
  try { return encodeEditableWorkbook(value); }
  catch (cause) { throw schemaError("Workbook request", cause); }
}

function canonicalContent(value: unknown): string {
  return canonicalJsonStringify(JSON.parse(JSON.stringify(value)));
}

type WorkbookTypeValue = z.infer<typeof WorkbookTypeSchema>;
type WorkbookImportResult = z.infer<typeof WorkbookImportResultSchema>;

function workbookRead(transport: DashboardTransport, path: string, signal?: AbortSignal) {
  return signal ? transport.requestJson(path, { signal }, { visibleOnly: true }) : transport.requestJson(path);
}

async function workbookCatalog(transport: DashboardTransport, signal?: AbortSignal): Promise<readonly WorkbookLibraryEntry[]> {
  const path = '/api/v1/workbooks/catalog';
  return parseOrThrow(WorkbookLibraryCatalogSchema, path, await workbookRead(transport, path, signal));
}

async function workbookCompatibility(transport: DashboardTransport, signal?: AbortSignal): Promise<z.infer<typeof WorkbookCompatibilitySchema>> {
  const path = '/api/v1/workbooks/compatibility';
  return parseOrThrow(WorkbookCompatibilitySchema, path, await workbookRead(transport, path, signal));
}

async function workbookTypes(transport: DashboardTransport, signal?: AbortSignal): Promise<readonly WorkbookTypeValue[]> {
  const path = '/api/v1/workbooks/types';
  const types = parseOrThrow(WorkbookTypeSchema.array(), path, await workbookRead(transport, path, signal));
  if (new Set(types.map(type => type.id)).size !== types.length) throw schemaError(path, 'duplicate workbook type identities');
  return types;
}

async function workbookPutType(transport: DashboardTransport, value: WorkbookTypeValue): Promise<WorkbookTypeValue> {
  const path = '/api/v1/workbooks/types', type = parseOrThrow(WorkbookTypeSchema, path, value);
  const saved = parseOrThrow(WorkbookTypeSchema, path, await transport.requestJson(path, { method: 'POST', body: JSON.stringify(type) }));
  if (canonicalContent(saved) !== canonicalContent(type)) throw schemaError(path, 'workbook type acknowledgment differs from request');
  return saved;
}

async function workbookClone(transport: DashboardTransport, libraryId: string, value: z.infer<typeof WorkbookCloneRequestSchema>): Promise<WorkbookImportResult> {
  const path = `/api/v1/workbooks/${encodeURIComponent(libraryId)}/clone`;
  const request = parseOrThrow(WorkbookCloneRequestSchema, path, value);
  return parseOrThrow(WorkbookImportResultSchema, path, await transport.requestJson(path, { method: 'POST', body: JSON.stringify(request) }));
}

async function workbookImport(transport: DashboardTransport, value: WorkbookImport): Promise<WorkbookImportResult> {
  const path = '/api/v1/workbooks/import';
  const request = parseOrThrow(WorkbookLibraryImportRequestSchema, path, 'workbook' in value ? { ...value, workbook: encodeWorkbook(value.workbook) } : value);
  const result = parseOrThrow(WorkbookImportResultSchema, path, await transport.requestJson(path, { method: 'POST', body: JSON.stringify(request) }));
  if ('workbook' in request) {
    const { libraryId, version, workbook } = result.workbook;
    if (version !== 1 || (request.importId !== undefined && libraryId !== workbookLocalImportLibraryId(request.importId))
      || canonicalContent(workbook) !== canonicalContent({ ...request.workbook, libraryId })) throw schemaError(path, 'imported workbook differs from request');
  }
  return result;
}

async function workbookLibraryAction(transport: DashboardTransport, libraryId: string, value: WorkbookLibraryAction): Promise<WorkbookLibraryActionResult> {
  const path = `/api/v1/workbooks/${encodeURIComponent(libraryId)}/library-actions`;
  const action = parseOrThrow(WorkbookLibraryActionSchema, path, value);
  const record = parseOrThrow(WorkbookLibraryActionResultSchema, path, await transport.requestJson(path, { method: 'POST', body: JSON.stringify(action) }));
  if (record.libraryId !== libraryId || canonicalContent(record.action) !== canonicalContent(action)) throw schemaError(path, 'library action identity mismatch');
  return record;
}

async function workbookLibraryActionStatus(transport: DashboardTransport, libraryId: string, operationId: string): Promise<z.infer<typeof WorkbookLibraryActionStatusSchema>> {
  const path = `/api/v1/workbooks/${encodeURIComponent(libraryId)}/library-actions/${encodeURIComponent(operationId)}`;
  const status = parseOrThrow(WorkbookLibraryActionStatusSchema, path, await transport.requestJson(path));
  if (status.state === 'recorded' && (status.record.libraryId !== libraryId || status.record.action.operationId !== operationId)) throw schemaError(path, 'library action identity mismatch');
  return status;
}

async function workbookList(transport: DashboardTransport, signal?: AbortSignal): Promise<readonly WorkbookSummary[]> {
  const path = "/api/v1/workbooks/list";
  const records = parseOrThrow(WorkbookListWireSchema, path, await workbookRead(transport, path, signal));
  if (new Set(records.map(record => record.libraryId)).size !== records.length) throw schemaError(path, "duplicate workbook identities");
  return deepFreeze(records);
}

async function workbookOpen(transport: DashboardTransport, libraryId: string, panelSignal?: AbortSignal): Promise<SavedWorkbook> {
  const path = `/api/v1/workbooks/${encodeURIComponent(libraryId)}`;
  const body = panelSignal ? await transport.requestJson(path, { signal: panelSignal }, { visibleOnly: true }) : await transport.requestJson(path);
  const record = parseOrThrow(SavedWorkbookWireSchema, path, body);
  if (record.libraryId !== libraryId) throw schemaError(path, "workbook identity mismatch");
  return decodeSavedWorkbook(record);
}

async function workbookSaveState(transport: DashboardTransport, libraryId: string) {
  const path = `/api/v1/workbooks/${encodeURIComponent(libraryId)}?saveState=1`;
  const state = parseOrThrow(WorkbookSaveStateSchema, path, await transport.requestJson(path));
  if (state.libraryId !== libraryId) throw schemaError(path, "workbook identity mismatch");
  return state;
}

async function workbookCreate(transport: DashboardTransport, workbook: unknown): Promise<SavedWorkbook> {
  const path = "/api/v1/workbooks";
  const request = parseOrThrow(WorkbookCreateRequestSchema, path, { workbook: encodeWorkbook(workbook) });
  if (request.workbook.libraryId !== undefined) throw schemaError(path, "new workbook already has a library identity");
  const record = parseOrThrow(SavedWorkbookWireSchema, path, await transport.requestJson(path, { method: "POST", body: JSON.stringify(request) }));
  if (record.version !== 1 || record.createdAt !== record.savedAt
    || canonicalContent(record.workbook) !== canonicalContent({ ...request.workbook, libraryId: record.libraryId })) throw schemaError(path, "created workbook differs from request");
  return decodeSavedWorkbook(record);
}

export class WorkbookSaveRequestError extends DashboardClientError {
  constructor(cause: unknown) {
    super({ kind: "schema", message: "Invalid workbook save request.", cause });
  }
}

function prepareWorkbookSave(libraryId: string, expectedVersion: number, workbook: unknown) {
  try {
    const request = WorkbookSaveRequestSchema.parse({ expectedVersion, workbook: encodeEditableWorkbook(workbook) });
    if (request.workbook.libraryId !== libraryId) throw new Error("workbook request identity mismatch");
    return request;
  } catch (cause) { throw new WorkbookSaveRequestError(cause); }
}

async function workbookSave(transport: DashboardTransport, libraryId: string, expectedVersion: number, workbook: unknown): Promise<SavedWorkbook> {
  const path = `/api/v1/workbooks/${encodeURIComponent(libraryId)}/save`;
  const request = prepareWorkbookSave(libraryId, expectedVersion, workbook);
  const record = parseOrThrow(SavedWorkbookWireSchema, path, await transport.requestJson(path, { method: "POST", body: JSON.stringify(request) }));
  if (record.libraryId !== libraryId || record.version !== expectedVersion + 1
    || canonicalContent(record.workbook) !== canonicalContent(request.workbook)) throw schemaError(path, "saved workbook identity, version or content mismatch");
  return decodeSavedWorkbook(record);
}

async function workbookCopyMapping(transport: DashboardTransport, libraryId: string, expectedVersion: number, worksheetId: string): Promise<SavedWorkbook> {
  const path = `/api/v1/workbooks/${encodeURIComponent(libraryId)}/copy-mapping`;
  const request = parseOrThrow(WorkbookCopyMappingRequestSchema, path, { expectedVersion, worksheetId });
  const record = parseOrThrow(SavedWorkbookWireSchema, path, await transport.requestJson(path, { method: "POST", body: JSON.stringify(request) }));
  if (record.libraryId !== libraryId || record.version !== expectedVersion + 1) throw schemaError(path, "copied mapping identity or version mismatch");
  return decodeSavedWorkbook(record);
}

export function createWorkbookLibraryQueries(transport: DashboardTransport): WorkbookLibraryQueries {
  const queries: WorkbookLibraryQueries = {
    workbookCatalog: signal => workbookCatalog(transport, signal),
    workbookCompatibility: signal => workbookCompatibility(transport, signal),
    workbookTypes: signal => workbookTypes(transport, signal),
    workbookPutType: value => workbookPutType(transport, value),
    workbookClone: (libraryId, value) => workbookClone(transport, libraryId, value),
    workbookImport: value => workbookImport(transport, value),
    workbookLibraryAction: (libraryId, value) => workbookLibraryAction(transport, libraryId, value),
    workbookLibraryActionStatus: (libraryId, operationId) => workbookLibraryActionStatus(transport, libraryId, operationId),
    workbookList: signal => workbookList(transport, signal),
    workbookOpen: (libraryId, panelSignal) => workbookOpen(transport, libraryId, panelSignal),
    workbookSaveState: libraryId => workbookSaveState(transport, libraryId),
    workbookCreate: workbook => workbookCreate(transport, workbook),
    workbookSave: (libraryId, expectedVersion, workbook) => workbookSave(transport, libraryId, expectedVersion, workbook),
    workbookCopyMapping: (libraryId, expectedVersion, worksheetId) => workbookCopyMapping(transport, libraryId, expectedVersion, worksheetId),
  };
  return Object.freeze(queries);
}
