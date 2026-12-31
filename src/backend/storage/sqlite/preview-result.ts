import { z } from "zod";
import { readRunPreviewResult, type RunResultRecord } from "../../../models/run/result.js";
import { isStoredRecordIntegrityFailure } from "./authority-errors.js";

export function readDisplayEvidence<T>(read: () => T, unavailable: (error: unknown) => boolean) {
  try {
    return { state: "available" as const, value: read() };
  } catch (error) {
    if (!unavailable(error)) throw error;
    return { state: "unavailable" as const, error };
  }
}

export function displayResult<T>(read: () => T): T | undefined {
  return readDisplayEvidence(read, error => isStoredRecordIntegrityFailure(error) && [
    "run-result-payload-invalid", "run_results-row-result_digest-mismatch", "terminal-result-completion-mismatch",
  ].includes(error.message)).value;
}

export function displayPreview(result: RunResultRecord) {
  return readDisplayEvidence(() => readRunPreviewResult(result), error =>
    error instanceof z.ZodError || error instanceof Error && error.message === "preview-result-schema-identity-mismatch").value;
}
