import { z } from "zod";
import type { RunRecord } from "../../../../models/run/record.js";
import { retainedRunProtectedBindings, valueFreeProtectedData } from "../../../../models/write-safety/protected-input.js";
import { sanitizeDebugText } from "../../../../rules/redaction/redaction.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { deriveWriteAuthorityReason, type WriteAuthorityReason, type WriteAuthorityReasonCode } from "../../../../rules/write-safety/write-safety.js";
import type { WriteIntentParkCode } from "../../../storage/sqlite/write-commit-contracts.js";

export function authorityExceptionDetail(error: unknown): string {
  const lines: string[] = [];
  const append = (value: unknown, role: string, depth: number): void => {
    if (depth > 8) {
      lines.push(`${role}:depth-limit`);
      return;
    }
    if (value instanceof AggregateError) {
      lines.push(`${role}:${value.name}:${value.message}`);
      value.errors.forEach((entry, index) => append(entry, `${role}.errors[${String(index)}]`, depth + 1));
      if (value.cause !== undefined) append(value.cause, `${role}.cause`, depth + 1);
      return;
    }
    if (value instanceof Error) {
      lines.push(`${role}:${value.name}:${value.message}`);
      if (value.cause !== undefined) append(value.cause, `${role}.cause`, depth + 1);
      return;
    }
    lines.push(`${role}:non-error:${String(value)}`);
  };
  append(error, "primary", 0);
  return lines.join("\n");
}

export function authorityReason(
  run: RunRecord,
  code: WriteAuthorityReasonCode,
  kind: WriteAuthorityReason["evidence"]["kind"],
  evidence: unknown,
): WriteAuthorityReason {
  const detail = kind === "exception"
    ? authorityExceptionDetail(evidence)
    : canonicalJsonStringify(evidence);
  const bindings = retainedRunProtectedBindings(run);
  const safeDetail = bindings.length === 0 ? detail : canonicalJsonStringify({ protectedBindings: bindings,
    evidence: kind === "exception" || kind === "session" ? "protected detail withheld" : valueFreeProtectedData(evidence, bindings) });
  return deriveWriteAuthorityReason(code, kind, safeDetail);
}

/** Internal: a post-fence failure that must durably park before resurfacing. */
export class PostFenceWriteFailure extends Error {
  readonly writeIntentId: string;
  readonly generation: number;
  readonly intentVersion: number;
  readonly parkCode: WriteIntentParkCode;
  readonly authorityReason: WriteAuthorityReason;
  readonly operatorMessage: string;

  constructor(input: Readonly<{
    writeIntentId: string;
    generation: number;
    intentVersion: number;
    parkCode: WriteIntentParkCode;
    authorityReason: WriteAuthorityReason;
    message: string;
    operatorMessage?: string;
    cause?: unknown;
  }>) {
    super(input.message, input.cause === undefined ? undefined : { cause: input.cause });
    this.name = "PostFenceWriteFailure";
    this.writeIntentId = input.writeIntentId;
    this.generation = input.generation;
    this.intentVersion = input.intentVersion;
    this.parkCode = input.parkCode;
    this.authorityReason = input.authorityReason;
    this.operatorMessage = input.operatorMessage ?? input.message;
  }
}

export function failureMessage(error: unknown): string {
  return error instanceof Error || error instanceof z.ZodError ? sanitizeDebugText(error.message) : "non-Error thrown";
}

export function containsSchemaFailure(error: unknown): boolean {
  if (error instanceof z.ZodError) return true;
  if (error instanceof AggregateError) {
    return error.errors.some((entry) => containsSchemaFailure(entry))
      || (error.cause !== undefined && containsSchemaFailure(error.cause));
  }
  return error instanceof Error && error.cause !== undefined && containsSchemaFailure(error.cause);
}

export function aggregateSecondaryFailure(
  primary: unknown,
  secondary: unknown,
  label: string,
): AggregateError {
  return new AggregateError(
    [primary, secondary],
    `${label}: ${failureMessage(primary)}; secondary failure: ${failureMessage(secondary)}`,
    { cause: primary },
  );
}
