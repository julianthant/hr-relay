import { randomUUID } from "node:crypto";
import { ApplicationLifecycleSchema } from "../../../models/dashboard/application-lifecycle.js";
import { runClaim } from "../../../models/run/record.js";
import { applicationPauseOf, applicationStateOf, interruptTransition } from "../../../rules/runs/run-interrupt.js";
import { ApplicationAdmissionRefusedError } from "../../storage/sqlite/run-store-contracts.js";
import { resumeAwaitsRetriedMembers } from "../queries/run-retry.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";

export interface ApplicationUpdateHost {
  pending(): boolean;
  install(): Promise<void>;
}

export function createApplicationLifecycle(input: Readonly<{
  database: AuthorityDatabase;
  workflowRegistered?: (workflowId: string) => boolean;
  requestQuit(): void;
  updateHost?: ApplicationUpdateHost;
  onFailure(error: unknown): void;
}>) {
  let quitting = false;
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  const snapshot = () => input.database.withAuthorityReadSnapshot(() => {
    const { runs: active, writeIntents, duoLeases, pendingArtifacts } = input.database.dashboard.readApplicationActivity("non-terminal");
    const admission = input.database.authority.runs.admission();
    const blocked = active.some(run => run.lifecycle.state === "parked-write")
      || writeIntents.some(intent => !["committed", "observed-present"].includes(intent.status));
    const busy = active.length > 0 || duoLeases.some(lease => lease.state === "held") || pendingArtifacts.length > 0;
    const runtime = input.database.authority.runtimeConfig.get();
    if (runtime === undefined) throw new ApplicationAdmissionRefusedError("application-runtime-unavailable");
    return ApplicationLifecycleSchema.parse({ runtimeGeneration: runtime.generation,
      state: applicationStateOf({ quitting, admission: admission.state }), pause: applicationPauseOf(active),
      targets: active.map(run => ({ runId: run.envelope.runId, expectedVersion: run.version,
        ...(run.pause === undefined ? {} : { pause: run.pause, resumeUnavailable: resumeAwaitsRetriedMembers(input.database.authority, run.envelope.runId) }),
        pauseUnavailable: input.workflowRegistered?.(run.envelope.workflow) === false || interruptTransition(run, { kind: "pause" }).state === "refused" })),
      update: input.updateHost === undefined ? "installer-unavailable" : busy || blocked ? "deferred" : input.updateHost.pending() ? "pending" : "idle",
      ...(active.some(run => run.lifecycle.state !== "parked-write" && input.workflowRegistered?.(run.envelope.workflow) === false)
        ? { quitUnavailable: true } : {}),
    });
  });
  const observeQuit = () => {
    scheduled = undefined;
    try {
      snapshot();
      if (input.database.authority.runs.quitAdmission() === undefined) return;
      const ready = input.database.dashboard.readApplicationActivity("non-terminal-runs")
        .every(run => run.lifecycle.state === "parked-write" || runClaim(run) === undefined && run.pause?.state === "paused");
      if (!ready) { scheduled = setTimeout(observeQuit, 50); return; }
      quitting = true;
      input.requestQuit();
    } catch (error) { input.onFailure(error); }
  };
  return Object.freeze({ snapshot,
    quitAccepted() { if (!quitting && scheduled === undefined) scheduled = setTimeout(observeQuit, 0); },
    async installIdleUpdate() {
      if (input.updateHost === undefined) throw new ApplicationAdmissionRefusedError("application-update-installer-unavailable");
      input.database.withAuthorityTransaction(repositories => {
        const current = snapshot();
        if (current.update !== "pending" || repositories.runs.admission().state !== "open") throw new ApplicationAdmissionRefusedError("application-update-work-active");
        repositories.runs.holdAdmission({ commandId: randomUUID(), runtimeGeneration: current.runtimeGeneration, reason: "update" });
      });
      try { await input.updateHost.install(); }
      catch (error) { throw new ApplicationAdmissionRefusedError("application-update-install-failed", { cause: error }); }
    },
    dispose() { if (scheduled !== undefined) clearTimeout(scheduled); scheduled = undefined; },
  });
}
