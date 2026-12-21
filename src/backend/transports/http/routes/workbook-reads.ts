import { z } from "zod";
import type { Context, HonoRequest } from "hono";
import { etag } from "hono/etag";
import { WorkbookIdSchema, WorkbookSaveStateSchema, WorkbookSummarySchema, encodeSavedWorkbook } from "../../../../models/dashboard/workbooks.js";
import { cellText } from "../../../../rules/spreadsheets/workbook-io.js";
import { WorkbookLibraryError } from "../../../workbooks/workbook-library-error.js";
import { createPositionedReadResponse } from "../read-reuse.js";
import type { DashboardApp } from "./api-types.js";
import type { WorkbooksRouteDeps } from "./workbooks.js";

export const LibraryPathSchema = z.strictObject({ libraryId: WorkbookIdSchema });
const OperationPathSchema = LibraryPathSchema.extend({ operationId: WorkbookIdSchema });

export function workbookRequest<Value>(schema: z.ZodType<Value>, value: unknown): Value {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new WorkbookLibraryError("WORKBOOK_INVALID", { cause: parsed.error });
  return parsed.data;
}
export function workbookPath<Value>(schema: z.ZodType<Value>, request: HonoRequest): Value {
  try { decodeURIComponent(new URL(request.url).pathname); }
  catch (cause) { throw new WorkbookLibraryError("WORKBOOK_INVALID", { cause }); }
  return workbookRequest(schema, request.param());
}

export function openWorkbookService(deps: WorkbooksRouteDeps) {
  return () => {
    if (deps.workbooks === undefined) throw new WorkbookLibraryError("WORKBOOK_STORAGE_FAILED");
    return deps.workbooks;
  };
}

function workbookRead<Wire extends object>(service: ReturnType<typeof openWorkbookService>, read: () => Wire, volatile = false) {
  const cacheControl = "private, no-cache";
  const respond = createPositionedReadResponse<Wire>(cacheControl);
  return (c: Pick<Context, "res" | "json">) => {
    c.res.headers.append("Vary", "X-Relay-Session");
    const serve = (position: number | undefined) => {
      if (position !== undefined && !volatile) return respond(position, read);
      return c.json(read(), 200, { "Cache-Control": cacheControl });
    };
    const { withReadPosition } = service();
    return withReadPosition === undefined ? serve(undefined) : withReadPosition(serve);
  };
}

export function registerWorkbookReadRoutes(app: DashboardApp, deps: WorkbooksRouteDeps): void {
  const service = openWorkbookService(deps);
  app.get("/api/v1/workbooks/list", c =>
    c.json(service().library.listWithType().map(({ record, typeId }) => WorkbookSummarySchema.parse({
      libraryId: record.libraryId, name: record.workbook.name, typeId,
      version: record.version, createdAt: record.createdAt, savedAt: record.savedAt,
      rowCount: record.workbook.sheets.reduce((count, sheet) => count + sheet.rows.length - (sheet.headerRow ?? 1), 0),
      sheets: record.workbook.sheets.map(sheet => ({ name: sheet.name, headerRow: sheet.sourceHeaderRow ?? sheet.headerRow ?? 1,
        columns: sheet.rows[(sheet.headerRow ?? 1) - 1].cells.map(cellText),
        ...(sheet.columnBindings === undefined ? {} : { columnBindings: sheet.columnBindings }),
      })),
    }))));
  app.get("/api/v1/workbooks/catalog", etag(), workbookRead(service, () => service().library.catalog(), true));
  app.get("/api/v1/workbooks/compatibility", etag(), workbookRead(service, () => service().library.compatibility(service().workflows)));
  app.get("/api/v1/workbooks/:libraryId/library-actions/:operationId", c => {
    const { libraryId, operationId } = workbookPath(OperationPathSchema, c.req);
    return c.json(service().library.libraryActionStatus(libraryId, operationId));
  });
  app.get("/api/v1/workbooks/types", etag(), workbookRead(service, () => service().library.types()));
  app.get("/api/v1/workbooks/:libraryId", c => {
    const { libraryId } = workbookPath(LibraryPathSchema, c.req);
    const { library, withReadPosition } = service();
    const saveState = c.req.queries("saveState");
    const headers = { "Cache-Control": "private, no-store" };
    if (saveState === undefined) return c.json(encodeSavedWorkbook(library.read(libraryId)), 200, headers);
    if (saveState.length !== 1 || saveState[0] !== "1") throw new WorkbookLibraryError("WORKBOOK_INVALID");
    if (withReadPosition === undefined) throw new WorkbookLibraryError("WORKBOOK_STORAGE_FAILED");
    return withReadPosition(() => {
      const { version, createdAt } = library.read(libraryId);
      return c.json(WorkbookSaveStateSchema.parse({ libraryId, version, createdAt,
        hasQueuedOperation: library.hasQueuedOperation(libraryId) }), 200, headers);
    });
  });
}
