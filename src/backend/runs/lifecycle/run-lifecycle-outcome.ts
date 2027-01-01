import type { RunExistence, RunRecordRefusal } from "../../../models/config/authority.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { RunMutationOutcome } from "./run-record-service.js";

export class RunLifecycleRefusedError extends Error {
  constructor(readonly outcome: RunMutationOutcome | RunExistence, options?: ErrorOptions) {
    super(`run lifecycle ${outcome.state === "refused" ? outcome.refusal.reason : outcome.state}`, options);
    this.name = "RunLifecycleRefusedError";
  }
}

export function requireLifecycleApplied(outcome: RunMutationOutcome | RunExistence): RunRecord {
  if ((outcome.state === "applied" || outcome.state === "applied-already") && "run" in outcome) return outcome.run;
  throw new RunLifecycleRefusedError(outcome);
}

export function refuseStoppedRun(current: Pick<RunRecord, "cancelRequested"> | undefined): void {
  if (current === undefined) throw new RunLifecycleRefusedError({ state: "refused", refusal: { reason: "lost" } });
  if (current.cancelRequested === true) throw new RunLifecycleRefusedError({ state: "refused", refusal: { reason: "invalid-state" } });
}

export function refused(refusal: RunRecordRefusal): Readonly<{ state: "refused"; refusal: RunRecordRefusal }> {
  return { state: "refused", refusal };
}

export function journalRun(run: RunRecord) {
  const lifecycle = run.lifecycle;
  return { kind: "run" as const, runId: run.envelope.runId, appliedVersion: run.version,
    ...(run.envelope.continuation === undefined ? {} : { continuation: run.envelope.continuation }),
    ...(lifecycle.state === "terminal" && (lifecycle.outcome === "cancelled" || lifecycle.outcome === "discarded" || lifecycle.outcome === "superseded")
      ? { terminal: { outcome: lifecycle.outcome, endedAt: lifecycle.endedAt } } : {}),
  };
}
