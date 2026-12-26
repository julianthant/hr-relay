import { sanitizeDebugText } from "../../../rules/redaction/redaction.js";
import { browserLoginFailure } from "../../systems/browser-shared/login-contract.js";
import { hasProtectedTransactionInput } from "../../../models/write-safety/protected-input.js";

import { TaskError } from "../../../workflow-kit/errors.js";
import {
  WriteSafetyAuthorityError,
  type WriteAuthorityReason,
} from "../../../rules/write-safety/write-authority-reason.js";
import {
  EidSchema,
  ErrorCodeSchema,
  FailureFingerprintSchema,
  FailureIdSchema,
  IsoInstantSchema,
  NodeIdSchema,
  TaskIdSchema,
} from "../../../rules/identity/ids.js";
import type { NodeId, TaskId } from "../../../rules/identity/ids.js";
import { RunRecordSchema } from "../../../models/run/record.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { deriveFailureFingerprint } from "../../../rules/runs/failure-fingerprint.js";
import { ErrorCatalogCodeSchema, failureCodeFromTaskCode, catalogCodeForThrown, type ErrorCatalogCode } from "../../../models/failures/error-catalog.js";
import {
  CURRENT_DIAGNOSTIC_SAFETY_VERSION,
  FailureRecordSchema,
  settledWriteState,
  signInPage,
  type FailureRecord,
} from "../../../models/trust/failure.js";

function writeAuthorityReasonFrom(error: unknown): WriteAuthorityReason | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 8; depth += 1) {
    if (current instanceof WriteSafetyAuthorityError) return current.authorityReason;
    if (!(current instanceof Error) || current.cause === undefined) return undefined;
    current = current.cause;
  }
  return undefined;
}

function subjectEvidence(subject: string) {
  return {
    kind: EidSchema.safeParse(subject).success ? ("eid" as const) : ("name" as const),
    digest: FailureFingerprintSchema.parse(sha256Hex(`hrauto:failure-subject:v1\0${subject}`)),
  };
}

export interface NodeFailureInput {
  readonly run: unknown;
  readonly failureId: unknown;
  readonly nodeId: NodeId;
  readonly taskId?: TaskId;
  readonly error: unknown;
  readonly occurredAt: unknown;
  readonly writes: readonly Readonly<{ status: string }>[] | "unknown";
  readonly secondaryCauses?: readonly FailureEvidenceCause[];
}

export type FailureEvidenceCause = Readonly<{ code: ErrorCatalogCode; summary: string; ocrDispatch?: "adapter-absent" }>;

const UNHANDLED_TASK_CODE = "unhandled";

function nodeFailureCode(error: unknown, taskError: TaskError | undefined): string {
  const thrown = catalogCodeForThrown(error);
  if (thrown !== undefined) return thrown;
  if (taskError !== undefined && taskError.code !== UNHANDLED_TASK_CODE) return failureCodeFromTaskCode(taskError.code);
  const own = taskError === undefined && error instanceof Error && "code" in error && typeof error.code === "string"
    ? ErrorCatalogCodeSchema.safeParse(failureCodeFromTaskCode(error.code)) : undefined;
  return own?.success === true ? own.data : "TASK_UNHANDLED_FAILURE";
}

export function followingFailureCause(error: unknown, context: string): FailureEvidenceCause {
  const code = ErrorCatalogCodeSchema.safeParse(nodeFailureCode(error, error instanceof TaskError ? error : undefined));
  return { code: code.success ? code.data : "TASK_UNHANDLED_FAILURE",
    summary: `${context}: ${error instanceof Error ? error.message : "a non-Error value"}` };
}

function failureSubject(taskError: TaskError | undefined, run: ReturnType<typeof RunRecordSchema.parse>) {
  return taskError?.subject === undefined || hasProtectedTransactionInput(run)
    ? {}
    : { subject: { expected: subjectEvidence(taskError.subject) } };
}

function failureWriteEvidence(writes: NodeFailureInput["writes"]) {
  return writes === "unknown"
    ? { writeState: "unknown", action: { operation: "commit" } }
    : { writeState: settledWriteState(writes) };
}

function failureDiagnostic(error: unknown, nodeId: NodeId) {
  if (!(error instanceof Error)) {
    return { diagnosticSafetyVersion: CURRENT_DIAGNOSTIC_SAFETY_VERSION, summary: `node ${nodeId} threw a non-Error value` };
  }
  return {
    summary: Buffer.from(sanitizeDebugText(error.message)).subarray(0, 32 * 1024).toString("utf8"),
    debug: failureDebugDetails(error),
  };
}

export function buildNodeFailureRecord(input: NodeFailureInput): FailureRecord {
  const run = RunRecordSchema.parse(input.run);
  const occurredAt = IsoInstantSchema.parse(input.occurredAt);
  const nodeId = NodeIdSchema.parse(input.nodeId);
  const taskId = input.taskId === undefined ? undefined : TaskIdSchema.parse(input.taskId);
  const taskError: TaskError | undefined = input.error instanceof TaskError ? input.error : undefined;
  const code = nodeFailureCode(input.error, taskError);
  const diagnostic = failureDiagnostic(input.error, nodeId);
  const { summary } = diagnostic;
  const transient = taskError?.transient ?? false;
  const writeAuthorityReason = writeAuthorityReasonFrom(input.error);
  return FailureRecordSchema.parse({
    ...diagnostic,
    failureId: FailureIdSchema.parse(input.failureId),
    fingerprint: deriveFailureFingerprint({
      workflowId: run.envelope.workflow,
      nodeId,
      ...(taskId === undefined ? {} : { taskId }),
      code,
    }),
    runId: run.envelope.runId,
    traceId: run.envelope.traceId,
    attempt: run.envelope.attempt,
    workflowId: run.envelope.workflow,
    nodeId,
    ...(taskId === undefined ? {} : { taskId }),
    code,
    transient,
    ...failureWriteEvidence(input.writes),
    ...failureSubject(taskError, run),
    causeChain: [{
      code,
      summary,
      role: "primary",
      transient,
    }, ...(input.secondaryCauses ?? []).map(cause => ({ ...cause, summary: sanitizeDebugText(cause.summary), role: "secondary", transient: false }))],
    remediation: [transient
      ? { kind: "retry-when-served", message: `Retry once the underlying condition clears: ${summary}` }
      : { kind: "operator-action", message: `Investigate and correct at the source: ${summary}` }],
    ...(writeAuthorityReason === undefined ? {} : { writeAuthorityReason }),
    ...(taskError?.earlierWriteIntentId === undefined ? {} : { earlierWriteIntentId: taskError.earlierWriteIntentId }),
    occurredAt,
  });
}

export interface EntryValidationFailureInput {
  readonly code?: "RUN_CONTINUATION_REFUSED";
  readonly run: unknown;
  readonly failureId: unknown;
  readonly problems: readonly string[];
  readonly occurredAt: unknown;
}

export function buildEntryValidationFailureRecord(input: EntryValidationFailureInput): FailureRecord {
  const run = RunRecordSchema.parse(input.run);
  if (input.problems.length === 0) {
    throw new Error(`run ${run.envelope.runId} entry validation failure requires at least one named problem`);
  }
  const code = ErrorCodeSchema.parse(input.code === undefined ? "RESUME_VALIDATION_FAILED" : input.code);
  const summary = [
    `ResumeValidationError: ${run.envelope.workflow} run ${run.envelope.runId}`
    + `${run.envelope.startAt === undefined ? "" : `, start at "${run.envelope.startAt}"`}:`,
    ...input.problems.map((problem) => `  ${problem}`),
  ].join("\n");
  return FailureRecordSchema.parse({
    failureId: FailureIdSchema.parse(input.failureId),
    fingerprint: deriveFailureFingerprint({ workflowId: run.envelope.workflow, code }),
    runId: run.envelope.runId,
    traceId: run.envelope.traceId,
    attempt: run.envelope.attempt,
    workflowId: run.envelope.workflow,
    code,
    summary,
    transient: false,
    writeState: "not-attempted",
    causeChain: [{ code, summary: "entry validation refused the resume before any browser launched", role: "primary", transient: false }],
    remediation: [{
      kind: "operator-action",
      message: "Start from the named step, or supply corrections validated against each producing contract's output schema.",
    }],
    occurredAt: IsoInstantSchema.parse(input.occurredAt),
  });
}

const DEBUG_TEXT_BUDGET = 96 * 1024;

function signInRefusalFrom(error: Error) {
  const login = browserLoginFailure(error);
  if (login === undefined) return undefined;
  return {
    system: login.system,
    step: login.step,
    ...(login.check === undefined ? {} : { check: login.check }),
    ...signInPage(login.observedUrl),
  };
}

function takeDebugText(text: string, remaining: { bytes: number }): string {
  const encoded = Buffer.from(text);
  let end = Math.min(encoded.byteLength, remaining.bytes);
  while (end > 0 && ((encoded[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  const result = encoded.subarray(0, end).toString("utf8");
  remaining.bytes -= Buffer.byteLength(result);
  return result;
}

export function failureDebugDetails(error: Error) {
  const texts = [error.stack ?? error.message];
  const seen = new Set<unknown>([error]);
  let cause: unknown = error.cause;
  while (cause instanceof Error && !seen.has(cause) && texts.length < 13) {
    seen.add(cause);
    texts.push(`${cause.name}: ${cause.stack ?? cause.message}`);
    cause = cause.cause;
  }
  const safe = texts.map(sanitizeDebugText);
  const signInRefusal = signInRefusalFrom(error);
  const originalBytes = safe.reduce((total, text) => total + Buffer.byteLength(text), 0);
  const remaining = { bytes: DEBUG_TEXT_BUDGET };
  const bounded = safe.map(text => takeDebugText(text, remaining));
  const retainedBytes = Buffer.byteLength(bounded[0] ?? "")
    + bounded.slice(1).reduce((total, text) => total + Buffer.byteLength(text), 0);
  return { stack: bounded[0] ?? "", causes: bounded.slice(1), originalBytes,
    omittedBytes: Math.max(0, originalBytes - retainedBytes),
    ...(signInRefusal === undefined ? {} : { signInRefusal }) };
}
