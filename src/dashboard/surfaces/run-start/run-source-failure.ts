import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import { DashboardClientError } from "../../client/errors.js";

const sentence = (code: "RERUN_SOURCE_READ_FAILED" | "RERUN_SOURCE_INPUT_PROTECTED") =>
  formatErrorCatalogFailure(createErrorCatalogFailure(code, {})).text;

export function sourceFailure(caught: unknown): Readonly<{ message: string; retryable: boolean }> {
  if (caught instanceof DashboardClientError && caught.code !== undefined) return { message: caught.message, retryable: caught.retryable };
  if (caught instanceof Error && caught.message === sentence("RERUN_SOURCE_INPUT_PROTECTED")) return { message: caught.message, retryable: false };
  return { message: sentence("RERUN_SOURCE_READ_FAILED"), retryable: true };
}
