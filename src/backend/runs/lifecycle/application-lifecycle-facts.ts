import type { ApplicationLifecycle } from "../../../models/dashboard/application-lifecycle.js";
import type { PredecessorRunRecord } from "../../../models/run/record.js";
import { applicationPauseOf, interruptTransition } from "../../../rules/runs/run-interrupt.js";
import { ApplicationAdmissionRefusedError } from "../../storage/sqlite/run-store-contracts.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { resumeAwaitsRetriedMembers } from "../queries/run-retry.js";

export type ApplicationLifecycleFacts = Readonly<{
  runtimeGeneration: number;
  admission: "open" | "draining";
  pause: ApplicationLifecycle["pause"];
  busy: boolean;
  runs: readonly Readonly<{
    runId: string; expectedVersion: number; workflow: string; parkedWrite: boolean;
    pause: PredecessorRunRecord["pause"]; resumeUnavailable: boolean; pauseRefused: boolean;
  }>[];
}>;

export function readApplicationLifecycleFacts(database: AuthorityDatabase): ApplicationLifecycleFacts {
  const { runs: active, writeIntents, duoLeases, pendingArtifacts } = database.dashboard.readApplicationActivity("non-terminal");
  const admission = database.authority.runs.admission();
  const runtime = database.authority.runtimeConfig.get();
  if (runtime === undefined) throw new ApplicationAdmissionRefusedError("application-runtime-unavailable");
  const blocked = active.some(run => run.lifecycle.state === "parked-write")
    || writeIntents.some(intent => !["committed", "observed-present"].includes(intent.status));
  const busy = active.length > 0 || duoLeases.some(lease => lease.state === "held") || pendingArtifacts.length > 0;
  return Object.freeze({ runtimeGeneration: runtime.generation, admission: admission.state, pause: applicationPauseOf(active),
    busy: busy || blocked,
    runs: active.map(run => ({ runId: run.envelope.runId, expectedVersion: run.version, workflow: run.envelope.workflow,
      parkedWrite: run.lifecycle.state === "parked-write", pause: run.pause,
      resumeUnavailable: run.pause !== undefined && resumeAwaitsRetriedMembers(database.authority, run.envelope.runId),
      pauseRefused: interruptTransition(run, { kind: "pause" }).state === "refused" })) });
}
