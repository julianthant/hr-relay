import { z } from "zod";
import { RunIdSchema } from "../../../rules/identity/ids.js";
import { ParkedWriteAuditMismatchError } from "../../../rules/write-safety/parked-resolution.js";

const unreadableWriteRuns = new WeakMap<Error, string>();
const FailedReadBackAuditSchema = z.object({
  request: z.object({ type: z.literal("fail-read-back"), target: z.object({ runId: RunIdSchema }) }),
  writeResolution: z.object({ runId: RunIdSchema }),
}).refine(({ request, writeResolution }) => request.target.runId === writeResolution.runId);

export function nameUnreadableWriteRun(error: Error, row: Record<string, unknown>): Error {
  if (!(error.cause instanceof ParkedWriteAuditMismatchError) || typeof row.payload_json !== "string") return error;
  const audit = FailedReadBackAuditSchema.safeParse(JSON.parse(row.payload_json));
  if (!audit.success) return error;
  const { runId } = audit.data.request.target;
  const named = new Error(`${error.message}: the Mark as failed record for run ${runId} is damaged`, { cause: error.cause });
  unreadableWriteRuns.set(named, runId);
  return named;
}

export function unreadableWriteRun(error: unknown): string | undefined {
  const pending = new Set<unknown>([error]);
  for (const cause of pending) {
    if (!(cause instanceof Error)) continue;
    const runId = unreadableWriteRuns.get(cause);
    if (runId !== undefined) return runId;
    pending.add(cause.cause);
    if (!(cause instanceof AggregateError)) continue;
    for (const member of cause.errors as readonly unknown[]) pending.add(member);
  }
  return undefined;
}
