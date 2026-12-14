import { CatalogedError } from "../../models/failures/cataloged-error.js";
import type { ErrorCatalogCode } from "../../models/failures/error-catalog.js";

export class WorkbookLibraryError extends CatalogedError<Extract<ErrorCatalogCode, `WORKBOOK_${string}`>> {
  constructor(code: Extract<ErrorCatalogCode, `WORKBOOK_${string}`>, options?: ErrorOptions) {
    super(code, undefined, options);
    this.name = "WorkbookLibraryError";
  }
}
