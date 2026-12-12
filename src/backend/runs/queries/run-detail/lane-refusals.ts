import { OcrReviewRefusedError } from "../../../processing/ocr/review-authority.js";
import { RunUnreadableError } from "../../../storage/sqlite/authority-errors.js";
import { DiagnosticBundleBytesMissingError, DiagnosticBundleCorruptError, LogDisplayRefusedError, LogIdentityRefusedError,
  ProjectionDegradedError, SectionUnavailableError, TargetNotFoundError } from "../../commands/refusals.js";
import { ProtectedSubjectDisplayRefusedError } from "../../start/protected-input.js";

const messageRefusals = [TargetNotFoundError, SectionUnavailableError, LogIdentityRefusedError,
  ProjectionDegradedError, DiagnosticBundleBytesMissingError, DiagnosticBundleCorruptError] as const;
const catalogRefusals = [LogDisplayRefusedError, OcrReviewRefusedError, ProtectedSubjectDisplayRefusedError, RunUnreadableError] as const;

export function isLaneRefusal(error: unknown): error is Error {
  return error instanceof Error && [...messageRefusals, ...catalogRefusals].some(Refusal => error instanceof Refusal);
}

export function throwLaneRefusal(name: string, message: string): never {
  const CatalogRefusal = catalogRefusals.find(candidate => candidate.name === name);
  if (CatalogRefusal !== undefined) throw new CatalogRefusal();
  const Refusal = messageRefusals.find(candidate => candidate.name === name);
  if (Refusal === undefined) throw new Error(`run-read-lane-unknown-refusal: ${name}`);
  throw new Refusal(message);
}
