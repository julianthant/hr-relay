import type { z } from "zod";
import {
  WorkbookImportResultSchema, SavedWorkbookWireSchema, WorkbookRevisionSchema, WorkbookListWireSchema, WorkbookHistoryWireSchema,
  WorkbookCreateRequestSchema, WorkbookSaveRequestSchema, WorkbookCopyMappingRequestSchema,
  encodeEditableWorkbook, decodeSavedWorkbook, type SavedWorkbook, type WorkbookSummary,
  WorkbookTypeSchema,
} from "../../../models/dashboard/workbooks.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { schemaError } from "../errors.js";
import type { DashboardTransport } from "../transport.js";
import { parseOrThrow } from "./query-parse.js";
import type { EditableWorkbook } from "../../../rules/spreadsheets/workbook-io.js";
import { WorkbookCloneRequestSchema, WorkbookLibraryImportRequestSchema, WorkbookLocalImportRequestSchema, WorkbookSharePointImportRequestSchema, workbookLocalImportLibraryId, WorkbookCompatibilitySchema, WorkbookLibraryCatalogSchema, WorkbookLibraryActionSchema, WorkbookLibraryActionResultSchema, WorkbookLibraryActionStatusSchema, WorkbookLibraryVersionViewSchema,
  type WorkbookLibraryEntry, type WorkbookLibraryAction, type WorkbookLibraryActionResult } from "../../../models/dashboard/workbook-library.js";

type WorkbookImport = (Omit<z.input<typeof WorkbookLocalImportRequestSchema>, 'workbook'> & { workbook: EditableWorkbook })
  | z.input<typeof WorkbookSharePointImportRequestSchema>;

export interface WorkbookLibraryQueries {
  workbookClone(libraryId: string, request: z.infer<typeof WorkbookCloneRequestSchema>): Promise<z.infer<typeof WorkbookImportResultSchema>>;
  workbookImport(request: WorkbookImport): Promise<z.infer<typeof WorkbookImportResultSchema>>;
  workbookCatalog(): Promise<readonly WorkbookLibraryEntry[]>;
  workbookCompatibility(): Promise<z.infer<typeof WorkbookCompatibilitySchema>>;
  workbookTypes(): Promise<readonly z.infer<typeof WorkbookTypeSchema>[]>;
  workbookPutType(type: z.infer<typeof WorkbookTypeSchema>): Promise<z.infer<typeof WorkbookTypeSchema>>;

  workbookLibraryVersion(libraryId: string, versionId: string): Promise<z.infer<typeof WorkbookLibraryVersionViewSchema>>;
  workbookLibraryAction(libraryId: string, action: WorkbookLibraryAction): Promise<WorkbookLibraryActionResult>;
  workbookLibraryActionStatus(libraryId: string, operationId: string): Promise<z.infer<typeof WorkbookLibraryActionStatusSchema>>;
  workbookList(): Promise<readonly WorkbookSummary[]>;
  workbookOpen(libraryId: string): Promise<SavedWorkbook>;
  workbookRevision(libraryId: string, version: number): Promise<SavedWorkbook>;
  workbookCreate(workbook: unknown): Promise<SavedWorkbook>;
  workbookSave(libraryId: string, expectedVersion: number, workbook: unknown): Promise<SavedWorkbook>;
  workbookCopyMapping(libraryId: string, expectedVersion: number, worksheetId: string): Promise<SavedWorkbook>;
  workbookHistory(libraryId: string): Promise<readonly SavedWorkbook[]>;
}

function encodeWorkbook(value: unknown) {
  try { return encodeEditableWorkbook(value); }
  catch (cause) { throw schemaError("Workbook request", cause); }
}

function canonicalContent(value: unknown): string {
  return canonicalJsonStringify(JSON.parse(JSON.stringify(value)));
}

export function createWorkbookLibraryQueries(transport: DashboardTransport): WorkbookLibraryQueries {
  return Object.freeze({
    async workbookCatalog() {
      const path = '/api/v1/workbooks/catalog';
      return parseOrThrow(WorkbookLibraryCatalogSchema, path, await transport.requestJson(path));
    },
    async workbookCompatibility() {
      const path = '/api/v1/workbooks/compatibility';
      return parseOrThrow(WorkbookCompatibilitySchema, path, await transport.requestJson(path));
    },
    async workbookTypes() {
      const path = '/api/v1/workbooks/types';
      const types = parseOrThrow(WorkbookTypeSchema.array(), path, await transport.requestJson(path));
      if (new Set(types.map(type => type.id)).size !== types.length) throw schemaError(path, 'duplicate workbook type identities');
      return types;
    },
    async workbookPutType(value: z.infer<typeof WorkbookTypeSchema>) {
      const path = '/api/v1/workbooks/types', type = parseOrThrow(WorkbookTypeSchema, path, value);
      const saved = parseOrThrow(WorkbookTypeSchema, path, await transport.requestJson(path, { method: 'POST', body: JSON.stringify(type) }));
      if (canonicalContent(saved) !== canonicalContent(type)) throw schemaError(path, 'workbook type acknowledgment differs from request');
      return saved;
    },
    async workbookLibraryVersion(libraryId: string, versionId: string) {
      const path = `/api/v1/workbooks/${encodeURIComponent(libraryId)}/versions/${encodeURIComponent(versionId)}`;
      const view = parseOrThrow(WorkbookLibraryVersionViewSchema, path, await transport.requestJson(path));
      if (view.libraryId !== libraryId || view.version.id !== versionId) throw schemaError(path, 'named version identity mismatch');
      return view;
    },
    async workbookClone(libraryId: string, value: z.infer<typeof WorkbookCloneRequestSchema>) {
      const path = `/api/v1/workbooks/${encodeURIComponent(libraryId)}/clone`;
      const request = parseOrThrow(WorkbookCloneRequestSchema, path, value);
      return parseOrThrow(WorkbookImportResultSchema, path, await transport.requestJson(path, { method: 'POST', body: JSON.stringify(request) }));
    },
    async workbookImport(value: WorkbookImport) {
      const path = '/api/v1/workbooks/import';
      const request = parseOrThrow(WorkbookLibraryImportRequestSchema, path, 'workbook' in value ? { ...value, workbook: encodeWorkbook(value.workbook) } : value);
      const result = parseOrThrow(WorkbookImportResultSchema, path, await transport.requestJson(path, { method: 'POST', body: JSON.stringify(request) }));
      if ('workbook' in request) {
        const { libraryId, version, workbook } = result.workbook;
        if (version !== 1 || (request.importId !== undefined && libraryId !== workbookLocalImportLibraryId(request.importId))
          || canonicalContent(workbook) !== canonicalContent({ ...request.workbook, libraryId })) throw schemaError(path, 'imported workbook differs from request');
      }
      return result;
    },
    async workbookLibraryAction(libraryId: string, value: WorkbookLibraryAction) {
      const path = `/api/v1/workbooks/${encodeURIComponent(libraryId)}/library-actions`;
      const action = parseOrThrow(WorkbookLibraryActionSchema, path, value);
      const record = parseOrThrow(WorkbookLibraryActionResultSchema, path, await transport.requestJson(path, { method: 'POST', body: JSON.stringify(action) }));
      if (record.libraryId !== libraryId || canonicalContent(record.action) !== canonicalContent(action)) throw schemaError(path, 'library action identity mismatch');
      return record;
    },
    async workbookLibraryActionStatus(libraryId: string, operationId: string) {
      const path = `/api/v1/workbooks/${encodeURIComponent(libraryId)}/library-actions/${encodeURIComponent(operationId)}`;
      const status = parseOrThrow(WorkbookLibraryActionStatusSchema, path, await transport.requestJson(path));
      if (status.state === 'recorded' && (status.record.libraryId !== libraryId || status.record.action.operationId !== operationId)) throw schemaError(path, 'library action identity mismatch');
      return status;
    },
    async workbookList() {
      const path = "/api/v1/workbooks/list";
      const records = parseOrThrow(WorkbookListWireSchema, path, await transport.requestJson(path));
      if (new Set(records.map(record => record.libraryId)).size !== records.length) throw schemaError(path, "duplicate workbook identities");
      return deepFreeze(records);
    },
    async workbookOpen(libraryId: string) {
      const path = `/api/v1/workbooks/${encodeURIComponent(libraryId)}`;
      const record = parseOrThrow(SavedWorkbookWireSchema, path, await transport.requestJson(path));
      if (record.libraryId !== libraryId) throw schemaError(path, "workbook identity mismatch");
      return decodeSavedWorkbook(record);
    },
    async workbookCreate(workbook: unknown) {
      const path = "/api/v1/workbooks";
      const request = parseOrThrow(WorkbookCreateRequestSchema, path, { workbook: encodeWorkbook(workbook) });
      if (request.workbook.libraryId !== undefined) throw schemaError(path, "new workbook already has a library identity");
      const record = parseOrThrow(SavedWorkbookWireSchema, path, await transport.requestJson(path, { method: "POST", body: JSON.stringify(request) }));
      if (record.version !== 1 || record.createdAt !== record.savedAt
        || canonicalContent(record.workbook) !== canonicalContent({ ...request.workbook, libraryId: record.libraryId })) throw schemaError(path, "created workbook differs from request");
      return decodeSavedWorkbook(record);
    },
    async workbookRevision(libraryId: string, version: number) {
      const path = `/api/v1/workbooks/${encodeURIComponent(libraryId)}/revisions/${version}`;
      parseOrThrow(WorkbookRevisionSchema, path, version);
      const record = parseOrThrow(SavedWorkbookWireSchema, path, await transport.requestJson(path));
      if (record.libraryId !== libraryId || record.version !== version) throw schemaError(path, "workbook revision identity mismatch");
      return decodeSavedWorkbook(record);
    },
    async workbookSave(libraryId: string, expectedVersion: number, workbook: unknown) {
      const path = `/api/v1/workbooks/${encodeURIComponent(libraryId)}/save`;
      const request = parseOrThrow(WorkbookSaveRequestSchema, path, { expectedVersion, workbook: encodeWorkbook(workbook) });
      if (request.workbook.libraryId !== libraryId) throw schemaError(path, "workbook request identity mismatch");
      const record = parseOrThrow(SavedWorkbookWireSchema, path, await transport.requestJson(path, { method: "POST", body: JSON.stringify(request) }));
      if (record.libraryId !== libraryId || record.version !== expectedVersion + 1
        || canonicalContent(record.workbook) !== canonicalContent(request.workbook)) throw schemaError(path, "saved workbook identity, version or content mismatch");
      return decodeSavedWorkbook(record);
    },
    async workbookCopyMapping(libraryId: string, expectedVersion: number, worksheetId: string) {
      const path = `/api/v1/workbooks/${encodeURIComponent(libraryId)}/copy-mapping`;
      const request = parseOrThrow(WorkbookCopyMappingRequestSchema, path, { expectedVersion, worksheetId });
      const record = parseOrThrow(SavedWorkbookWireSchema, path, await transport.requestJson(path, { method: "POST", body: JSON.stringify(request) }));
      if (record.libraryId !== libraryId || record.version !== expectedVersion + 1) throw schemaError(path, "copied mapping identity or version mismatch");
      return decodeSavedWorkbook(record);
    },
    async workbookHistory(libraryId: string) {
      const path = `/api/v1/workbooks/${encodeURIComponent(libraryId)}/history`;
      const records = parseOrThrow(WorkbookHistoryWireSchema, path, await transport.requestJson(path));
      if (records.some((record, index) => record.libraryId !== libraryId || (index > 0 && record.version < records[index - 1].version)
        || record.createdAt !== records[0].createdAt)) throw schemaError(path, "workbook history identity or revision order mismatch");
      return records.map(decodeSavedWorkbook);
    },
  });
}
