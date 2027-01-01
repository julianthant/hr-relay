import type { RunRecord } from "../../../../models/run/record.js";
import { queuedWriteRecheck } from "../../../runs/lifecycle/held-write-recheck.js";
import type { coldPreflightRecheckPort } from "../../../runs/lifecycle/run-record-service.js";
import type { AuthorityRepositories } from "../../../storage/sqlite/authority-repositories.js";

interface RecheckPorts {
  readonly authority: AuthorityRepositories;
  readonly lifecycle: ReturnType<typeof coldPreflightRecheckPort>;
  readonly signal: AbortSignal;
  pollingPossible(this: void, workflowId: string): boolean;
}

export function protectedRechecks(authority: AuthorityRepositories, runs: readonly RunRecord[]): readonly RunRecord[] {
  return runs.filter(run => !run.envelope.dryRun && queuedWriteRecheck(authority, run));
}

export function createWorkerRechecks({ authority, lifecycle, signal, pollingPossible }: RecheckPorts) {
  const pending = new Map<string, { candidates: readonly RunRecord[]; cause: unknown }>();
  const hasQueuedCheck = (runs: readonly RunRecord[]) => runs.some(run => run.envelope.startAt !== undefined
    && authority.writeIntents.listByRun(run.envelope.runId).some(intent => intent.status === "parked" && intent.recheck !== undefined));

  function restore(candidates: readonly RunRecord[], workflowId: string, cause: unknown) {
    if (signal.aborted) return { restored: false, deferred: true, errors: [] };
    if (candidates.length === 0) return { restored: false, deferred: false, errors: [] };
    try {
      if (pollingPossible(workflowId)) {
        const waiting = candidates.filter(run => run.envelope.startAt !== undefined && !run.envelope.dryRun);
        if (waiting.length > 0) pending.set(workflowId, { candidates: waiting, cause });
        return { restored: false, deferred: true, errors: [] };
      }
      pending.delete(workflowId);
      return { restored: lifecycle.restoreColdPreflightRechecks(candidates, workflowId), deferred: false, errors: [] };
    } catch (error) { return { restored: false, deferred: false, errors: [error] }; }
  }

  function retain(workflowId: string, runs: readonly RunRecord[], error: unknown) {
    const candidates = runs.filter(run => !run.envelope.dryRun && run.envelope.startAt !== undefined && hasQueuedCheck([run]));
    if (candidates.length === 0 || signal.aborted) return false;
    if (pollingPossible(workflowId)) pending.set(workflowId, { candidates, cause: error ?? pending.get(workflowId)?.cause });
    return true;
  }

  return { hasQueuedCheck, restore, retain, pending: (workflowId: string) => pending.get(workflowId) };
}
