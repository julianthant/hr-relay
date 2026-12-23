import { z } from "zod";
import type { AnyCommitTaskContract } from "../../../../models/task/task-contract.js";
import type { RunRecord } from "../../../../models/run/record.js";
import { retainedRunProtectedBindings, valueFreeProtectedData } from "../../../../models/write-safety/protected-input.js";
import { sanitizeDebugText } from "../../../../rules/redaction/redaction.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { TaskError } from "../../../../workflow-kit/errors.js";
import { deriveWriteAuthorityReason, type WriteAuthorityReason, type WriteAuthorityReasonCode, type WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import type { WriteIntentParkCode } from "../../../storage/sqlite/write-commit-contracts.js";

export function requireMatchingProof(
  { commitContract, commitInput }: Readonly<{ commitContract: AnyCommitTaskContract; commitInput: unknown }>,
  proof: unknown,
  intent?: WriteIntentRecord,
): void {
  const matches = commitContract.writeSafety.matchesRetainedProof;
  if (matches === undefined) return;
  if ((intent !== undefined && intent.taskId !== commitContract.id) || Reflect.apply(matches, undefined, [commitInput, proof]) !== true) {
    throw new Error(`${commitContract.id} retained proof does not match the current request`);
  }
}

export function unresolvedSaveRefusal(
  { taskId, runId }: Readonly<{ taskId: AnyCommitTaskContract["id"]; runId: string }>, saves: readonly WriteIntentRecord[], message: string,
): Error {
  const earlier = saves.find(save => save.status === "parked" && save.runId !== runId);
  return earlier === undefined ? new Error(message)
    : new TaskError(taskId, "EARLIER_SAVE_UNRESOLVED", message, { earlierWriteIntentId: earlier.writeIntentId });
}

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

type FencedFailureInput = Readonly<{ run: RunRecord; intent: Pick<WriteIntentRecord, "writeIntentId" | "generation" | "version"> }>;
type CommitSettlement =
  | Readonly<{ state: "done"; raw: unknown }>
  | Readonly<{ state: "failed"; error: unknown }>;

export function postFenceTaskFailure(
  input: FencedFailureInput, detail: string, reasonCode: WriteAuthorityReasonCode, cause: unknown,
): PostFenceWriteFailure {
  return new PostFenceWriteFailure({
    writeIntentId: input.intent.writeIntentId,
    generation: input.intent.generation,
    intentVersion: input.intent.version,
    parkCode: "unknown",
    message: `${detail}; whether the external write landed is unknown: ${failureMessage(cause)}`,
    operatorMessage: `${detail}; whether the external write landed is unknown`,
    authorityReason: authorityReason(input.run, reasonCode, "exception", cause),
    cause,
  });
}

export function requireSuccessfulCommit(
  input: FencedFailureInput, taskId: string, commitSettlement: CommitSettlement,
  emissionFailure: Readonly<{ error: unknown }> | undefined,
): unknown {
  if (commitSettlement.state === "failed" && emissionFailure !== undefined) {
    const combined = aggregateSecondaryFailure(
      commitSettlement.error,
      emissionFailure.error,
      `${taskId} task and post-settlement observation emission both failed`,
    );
    throw postFenceTaskFailure(input,
      `${taskId} threw after the fence and its observation writer also failed`,
      "post-fence-commit-and-observation-exception",
      combined,
    );
  }
  if (commitSettlement.state === "failed") {
    throw postFenceTaskFailure(input,
      `${taskId} threw after the fence`,
      containsSchemaFailure(commitSettlement.error)
        ? "commit-output-schema-failure"
        : "post-fence-commit-exception",
      commitSettlement.error,
    );
  }
  return commitSettlement.raw;
}

export function unprovedTransactionLease(
  run: RunRecord, intent: FencedFailureInput["intent"], taskId: string, error: unknown,
): PostFenceWriteFailure {
  return new PostFenceWriteFailure({
    writeIntentId: intent.writeIntentId,
    generation: intent.generation,
    intentVersion: intent.version,
    parkCode: "unknown",
    message: `${taskId} transaction lease failed after the fence; whether the external write landed `
      + `is unknown: ${failureMessage(error)}`,
    operatorMessage: `${taskId} transaction lease failed after the fence; whether the external write landed is unknown`,
    authorityReason: authorityReason(run, "post-fence-session-exception", "session", authorityExceptionDetail(error)),
    cause: error,
  });
}
