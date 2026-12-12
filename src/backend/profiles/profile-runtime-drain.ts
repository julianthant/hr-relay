import { randomUUID } from "node:crypto";
import { ERROR_CATALOG } from "../../models/failures/error-catalog.js";
import { runClaim } from "../../models/run/record.js";
import { lifecycleCommandId, stopPauseCommandId } from "../../rules/commands/lifecycle-command-id.js";
import { requireLifecycleApplied } from "../runs/lifecycle/run-record-service.js";
import { requireStoppedPool } from "../runtime/workers/worker-pool.js";
import type { composeProfileActivity } from "./profile-runtime.js";

type ActivityInput = Parameters<typeof composeProfileActivity>[0];
type Work = { failures: unknown[]; pending: Promise<void>[]; stopId: string };

async function shutdownWorkers(input: ActivityInput, stopId: string, busy: () => boolean) {
  input.database.withAuthorityTransaction(repositories => {
    if (repositories.runs.admission().state === "open") {
      const runtime = repositories.runtimeConfig.get();
      if (runtime === undefined) throw new Error("application-runtime-unavailable");
      repositories.runs.holdAdmission({ commandId: randomUUID(), runtimeGeneration: runtime.generation, reason: "shutdown" });
    }
    for (const run of input.database.dashboard.readApplicationActivity().runs) {
      if (run.lifecycle.state === "terminal" || run.lifecycle.state === "parked-write") continue;
      requireLifecycleApplied(input.lifecycle.pause({
        commandId: stopPauseCommandId(root => lifecycleCommandId("shutdown-pause", { stopId, runId: root }), run, runId => repositories.runs.get(runId)),
        runId: run.envelope.runId, expectedVersion: run.version, origin: "shutdown",
      }));
    }
  });
  if ("state" in input.supervisor) {
    if (busy()) throw new Error("profile-resource-closure-unproved");
  } else requireStoppedPool(await input.supervisor.stopAll("shutdown"));
}

function cancelRun(input: ActivityInput, stopId: string, runId: string) {
  const current = input.lifecycle.read(runId);
  if (current.state !== "present") throw new Error("profile-run-custody-unavailable");
  if (current.run.lifecycle.state === "terminal" || current.run.lifecycle.state === "parked-write") return;
  if (current.run.cancelRequested === true) return;
  const standalone = current.run.envelope.parent === undefined
    && input.database.authority.runs.listChildren(current.run.envelope.runId).every(child => child.lifecycle.state === "terminal");
  if (runClaim(current.run) !== undefined && standalone) {
    requireLifecycleApplied(input.lifecycle.transition({
      commandId: randomUUID(), runId: current.run.envelope.runId, expectedVersion: current.run.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: input.clock.now().toISOString(),
        errorSummary: `RUN_LOGOUT_CANCELLED: ${ERROR_CATALOG.RUN_LOGOUT_CANCELLED.text}` },
    }));
  } else if (current.run.pause === undefined) {
    requireLifecycleApplied(input.lifecycle.pause({
      commandId: stopPauseCommandId(root => lifecycleCommandId("logout-pause", { stopId, runId: root }), current.run, id => input.database.authority.runs.get(id)),
      runId: current.run.envelope.runId, expectedVersion: current.run.version, origin: "sign-out",
    }));
  }
}

function logoutWorkers(input: ActivityInput, { failures, pending, stopId }: Work, busy: () => boolean) {
  try {
    for (const run of input.database.custody.readProfileResourceCustody().runs) {
      try { cancelRun(input, stopId, run.envelope.runId); }
      catch (error) { failures.push(error); }
    }
  } catch (error) { failures.push(error); }
  try {
    pending.push("state" in input.supervisor
      ? (busy() ? Promise.reject(new Error("profile-resource-closure-unproved")) : Promise.resolve())
      : input.supervisor.stopAll("logout").then(requireStoppedPool));
  } catch (error) { failures.push(error); }
}

export function drainProfileWork(input: ActivityInput, profileId: string, shutdown: boolean, busy: () => boolean) {
  const failures: unknown[] = [], pending: Promise<void>[] = [], stopId = randomUUID();
  for (const activity of input.commandActivities ?? []) {
    try { activity.requestCancellation(profileId); } catch (error) { failures.push(error); }
    try { pending.push(activity.awaitCancellation()); } catch (error) { failures.push(error); }
  }
  if (shutdown) pending.push(shutdownWorkers(input, stopId, busy));
  else logoutWorkers(input, { failures, pending, stopId }, busy);
  return Promise.allSettled(pending).then(results => {
    const errors: unknown[] = [...failures];
    for (const result of results) if (result.status === "rejected") { const reason: unknown = result.reason; errors.push(reason); }
    if (errors.length) throw new AggregateError(errors, shutdown ? "profile-resource-shutdown-unproved" : "profile-resource-drain-unproved");
  });
}
