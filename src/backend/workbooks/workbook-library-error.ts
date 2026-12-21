import { CatalogedError } from "../../models/failures/cataloged-error.js";
import type { ErrorCatalogCode } from "../../models/failures/error-catalog.js";

const workbookConflicts = new Set([
  "WORKBOOK_NAME_EXISTS",
  "WORKBOOK_VERSION_NAME_EXISTS",
  "WORKBOOK_OPERATION_CONFLICT",
  "WORKBOOK_VERSION_CONFLICT",
  "WORKBOOK_VERSION_IN_USE",
  "WORKBOOK_TYPE_IN_USE",
  "WORKBOOK_LIBRARY_IN_USE",
  "WORKBOOK_INTAKE_SOURCE_CONFLICT",
  "WORKBOOK_METADATA_UNSUPPORTED",
  "WORKBOOK_SYNC_LINK_REQUIRED",
  "WORKBOOK_SYNC_CONTEXT_CHANGED",
  "WORKBOOK_SYNC_IMPORT_FAILED",
  "WORKBOOK_SYNC_LAYOUT_CHANGED",
]);

function workbookDisposition(code: string) {
  if (code === "WORKBOOK_NOT_FOUND" || code === "WORKBOOK_REVISION_UNAVAILABLE") return "not-found";
  if (code === "WORKBOOK_INVALID" || code === "WORKBOOK_MAPPING_SAVE_REFUSED") return "invalid";
  return workbookConflicts.has(code) ? "refused" : "failed";
}

export class WorkbookLibraryError extends CatalogedError<Extract<ErrorCatalogCode, `WORKBOOK_${string}`>> {
  constructor(code: Extract<ErrorCatalogCode, `WORKBOOK_${string}`>, options?: ErrorOptions & { message?: string }) {
    super(code, { disposition: workbookDisposition(code), retryable: false, wireText: "message" }, options?.message, options);
    this.name = "WorkbookLibraryError";
  }
}
