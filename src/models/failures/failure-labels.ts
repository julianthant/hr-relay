import { FAILURE_LABELS } from "./failure-label-catalog.js";
import { ErrorCatalogCodeSchema, type ErrorCatalogCode } from "./error-catalog.js";
const UNLISTED_STORAGE_FAILURES: ReadonlySet<ErrorCatalogCode> = new Set<ErrorCatalogCode>([
  "WORKBOOK_OPERATION_CONFLICT", "WORKBOOK_METADATA_UNSUPPORTED", "WORKBOOK_REVISION_UNAVAILABLE", "WORKBOOK_OUTPUT_SOURCE_UNAVAILABLE",
  "WORKBOOK_STORAGE_FAILED", "WORKBOOK_STORAGE_CORRUPT", "WORKBOOK_NOT_FOUND", "WORKBOOK_INVALID", "WORKBOOK_VERSION_CONFLICT", "WORKBOOK_PROVIDER_UNAVAILABLE",
]);
export function isUnlistedStorageFailure(code: string): boolean {
  const registered = ErrorCatalogCodeSchema.safeParse(code);
  return registered.success && UNLISTED_STORAGE_FAILURES.has(registered.data);
}
export function operatorFailureLabel(code: string): string | undefined {
  const registered = ErrorCatalogCodeSchema.safeParse(code);
  return registered.success ? FAILURE_LABELS[registered.data] : undefined;
}
