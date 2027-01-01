import { randomUUID } from "node:crypto";
import { WireErrorSchema } from "../../../../models/dashboard/primitives.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import type { DebugEventEmitter } from "../../../logs/debug-events.js";
import { appendLocalDebug } from "../../../storage/events/local-debug-log.js";
import { ReadLaneReadError } from "../../../storage/sqlite/dashboard-read-host.js";

export type ReadFailureCause = "ROW_READ_DEADLINE_EXCEEDED" | "ROW_REFUSAL_UNDESCRIBED" | "SCHEMA_INVALID";

export interface StreamReadDiagnostics {
  readonly writer: DebugEventEmitter;
  readonly onLoggingFault: (details: { correlationId: string; area: string }) => void;
}

interface ReadFailure {
  readonly area: string;
  readonly fallback: ReadFailureCause;
  readonly error?: unknown;
  readonly outcome?: "DASHBOARD_READ_FAILED" | "INTERNAL_FAILURE";
  readonly phases?: string | undefined;
}

async function appendReadFailure(writer: DebugEventEmitter, failure: ReadFailure, correlationId: string): Promise<void> {
  const code = ReadLaneReadError.causeCode(failure.error, failure.fallback);
  const message = [failure.phases, ReadLaneReadError.causeDetail(failure.error)].filter(part => part !== undefined).join("; ");
  const context = { category: "sse", phase: "failed", area: failure.area, correlationId };
  const emit = async (input: unknown) => { await writer.emit(input); };
  await Promise.all([
    emit({ ...context, code: failure.outcome ?? "DASHBOARD_READ_FAILED", reason: "row-read-refused" }),
    emit({ ...context, code, reason: "row-read-cause", ...(message === "" ? {} : { message }) }),
  ]);
}

export function recordReadFailure(diagnostics: StreamReadDiagnostics | undefined, failure: ReadFailure): void {
  if (diagnostics === undefined) return;
  const correlationId = randomUUID();
  void appendReadFailure(diagnostics.writer, failure, correlationId)
    .catch(() => diagnostics.onLoggingFault({ correlationId, area: failure.area }));
}

export function recordStreamLoggingFault(fault: { correlationId: string; area: string; stateRoot: string; build: string; now: Date }): void {
  const { correlationId, area } = fault;
  const event = { category: "boot", phase: "failed", area, code: "LOGGING_UNAVAILABLE", reason: "stream-diagnostic-append-failed", pinned: true } as const;
  try { appendLocalDebug({ ...fault, event }); }
  catch { process.stderr.write(JSON.stringify({ ...event, correlationId }) + "\n"); }
}

export const readFailed = () => WireErrorSchema.parse({
  state: "error", code: "DASHBOARD_READ_FAILED", message: ERROR_CATALOG.DASHBOARD_READ_FAILED.text, retryable: true,
});
