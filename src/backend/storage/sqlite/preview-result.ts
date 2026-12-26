import { z } from "zod";
import { readRunPreviewResult, type RunResultRecord } from "../../../models/run/result.js";
import { isStoredRecordIntegrityFailure } from "./authority-errors.js";

export function displayResult<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if (!isStoredRecordIntegrityFailure(error) || !["run-result-payload-invalid", "run_results-row-result_digest-mismatch",
      "terminal-result-completion-mismatch"].includes(error.message)) throw error;
    return undefined;
  }
}

export function displayPreview(result: RunResultRecord) {
  try {
    return readRunPreviewResult(result);
  } catch (error) {
    if (!(error instanceof z.ZodError || error instanceof Error && error.message === "preview-result-schema-identity-mismatch")) throw error;
    return undefined;
  }
}
