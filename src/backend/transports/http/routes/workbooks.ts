import type { z } from "zod";
import type { Context } from "hono";
import { WorkbookTypeSchema, WorkbookCreateRequestSchema, WorkbookSaveRequestSchema, WorkbookCopyMappingRequestSchema, decodeEditableWorkbook, encodeSavedWorkbook } from "../../../../models/dashboard/workbooks.js";
import { WorkbookCloneRequestSchema, WorkbookLibraryActionSchema, WorkbookLibraryImportRequestSchema } from "../../../../models/dashboard/workbook-library.js";
import type { WorkbookLibraryService, WorkbookReferenceWorkflow } from "../../../workbooks/workbook-library-service.js";
import type { DashboardApp } from "./api-types.js";
import { readBoundedUpload } from "./bounded-upload.js";
import { wireError } from "./failure-status.js";
import { LibraryPathSchema, openWorkbookService, registerWorkbookReadRoutes, workbookPath, workbookRequest } from "./workbook-reads.js";

const WORKBOOK_REQUEST_MAX_BYTES = 64 * 1024 * 1024;

export interface WorkbooksRouteDeps {
  readonly workbooks?: Readonly<{ library: WorkbookLibraryService; workflows: readonly WorkbookReferenceWorkflow[];
    withReadPosition?: (read: (position: number | undefined) => Response) => Response }>;
}

async function withWorkbookBody<Value>(
  c: Pick<Context, "req" | "json">,
  schema: z.ZodType<Value>,
  respond: (request: Value) => Response | Promise<Response>,
): Promise<Response> {
  const bytes = Number(c.req.header("content-length")) > WORKBOOK_REQUEST_MAX_BYTES
    ? undefined
    : await readBoundedUpload(c.req.raw.body, WORKBOOK_REQUEST_MAX_BYTES);
  if (bytes === undefined) return c.json(wireError("WORKBOOK_INVALID", "Workbook requests are limited to 64 MiB.", false), 413);
  const input: unknown = JSON.parse(new TextDecoder().decode(bytes));
  return respond(workbookRequest(schema, input));
}

export function registerWorkbookRoutes(app: DashboardApp, deps: WorkbooksRouteDeps): void {
  registerWorkbookReadRoutes(app, deps);
  const service = openWorkbookService(deps);
  app.post("/api/v1/workbooks/import", c => withWorkbookBody(c, WorkbookLibraryImportRequestSchema, async request =>
    c.json('source' in request ? await service().library.importSharePoint(request, c.req.raw.signal)
      : service().library.importWorkbook(request), 201)));
  app.post("/api/v1/workbooks/:libraryId/clone", c => {
    const { libraryId } = workbookPath(LibraryPathSchema, c.req);
    return withWorkbookBody(c, WorkbookCloneRequestSchema, request => c.json(service().library.cloneWorkbook(libraryId, request), 201));
  });
  app.post("/api/v1/workbooks/:libraryId/library-actions", c => {
    const { libraryId } = workbookPath(LibraryPathSchema, c.req);
    return withWorkbookBody(c, WorkbookLibraryActionSchema, async request =>
      c.json(await service().library.libraryAction(libraryId, request, c.req.raw.signal)));
  });
  app.post("/api/v1/workbooks", c => withWorkbookBody(c, WorkbookCreateRequestSchema, request =>
    c.json(encodeSavedWorkbook(service().library.create(decodeEditableWorkbook(request.workbook))), 201)));
  app.post("/api/v1/workbooks/types", c => withWorkbookBody(c, WorkbookTypeSchema, request => c.json(service().library.putType(request))));
  app.post("/api/v1/workbooks/:libraryId/save", c => {
    const { libraryId } = workbookPath(LibraryPathSchema, c.req);
    return withWorkbookBody(c, WorkbookSaveRequestSchema, request =>
      c.json(encodeSavedWorkbook(service().library.save(libraryId, request.expectedVersion, decodeEditableWorkbook(request.workbook)))));
  });
  app.post("/api/v1/workbooks/:libraryId/copy-mapping", c => {
    const { libraryId } = workbookPath(LibraryPathSchema, c.req);
    return withWorkbookBody(c, WorkbookCopyMappingRequestSchema, request =>
      c.json(encodeSavedWorkbook(service().library.copyMapping(libraryId, request.expectedVersion, request.worksheetId))));
  });
}
