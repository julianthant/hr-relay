import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../models/failures/error-catalog.js";
import type { RerunValuesRefusalCode } from "../../../models/dashboard/rerun-values.js";
import { DashboardClientError } from "../../client/errors.js";

export class RerunSourceRefusal extends Error {
  constructor(readonly code: RerunValuesRefusalCode) {
    super(`Rerun unavailable: ${code}`);
    this.name = "RerunSourceRefusal";
  }
}

const sentence = (code: "RERUN_SOURCE_READ_FAILED" | "RERUN_SOURCE_INPUT_PROTECTED") =>
  formatErrorCatalogFailure(createErrorCatalogFailure(code, {})).text;

export function sourceFailure(caught: unknown): Readonly<{ message: string; retryable: boolean }> {
  if (caught instanceof RerunSourceRefusal && caught.code === "source-invalid") {
    return { message: "Use Start run because the earlier run’s source could not be verified.", retryable: false };
  }
  if (caught instanceof RerunSourceRefusal && caught.code === "source-stale") {
    return { message: "Reopen Rerun from the current Queue row because the earlier run changed — Couldn't read the earlier run.", retryable: false };
  }
  if (caught instanceof RerunSourceRefusal && caught.code === "source-ineligible") {
    return { message: "This run isn't eligible for Rerun.", retryable: false };
  }
  if (caught instanceof DashboardClientError && caught.code !== undefined) return { message: caught.message, retryable: caught.retryable };
  if (caught instanceof Error && caught.message === sentence("RERUN_SOURCE_INPUT_PROTECTED")) return { message: caught.message, retryable: false };
  return { message: sentence("RERUN_SOURCE_READ_FAILED"), retryable: true };
}
