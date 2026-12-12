import { randomUUID } from "node:crypto";
import { WorkerPoolMemberSchema } from "../../../../models/run/worker-slot.js";
import { createNominatimGeocodeAdapter } from "../../../processing/providers/geocode-adapters.js";
import { createTimeoutDeadlineScheduler } from "../../../runtime/scheduling/timeout-deadline-scheduler.js";
import { createDuoCredentialStore } from "../../../storage/configuration/duo-credential-store.js";
import { READABLE_WORKFLOW_MODULES } from "../../registries/workflow-registry.js";

import { composeWorkerPool, productionWorkerLaunch, realWorkerProcessSpawner } from "./worker-process.js";
import { closingSharedBrowser, createWorkflowBrowserServer } from "../../../runtime/browser/workflow-browser-server.js";
import { createParentLoginMutex } from "../../../runtime/browser/parent-login-mutex.js";
import { authorizeWorkflowBrowser, createBrowserControlAdmissions } from "./workflow-browser-scope.js";
import { prepareWriteSafety } from "./write-safety.js";
import type { DashboardStartup } from "./dashboard-wiring.js";

export function superviseDashboard(ctx: DashboardStartup, assertAssistantEffect: (commandId: string) => void) {
  const { profile, clock, input, admission, resolved, protectedSecrets, database, logWriter, assistantAccess, context, ids, lifecycle, repoRoot, env, frontend, projection, reportSupervisorFault, debugEvents, runtimePreflight } = ctx;
  profile.runtime.activity.beginSupervisorConstruction(profile.token);
  const nominatim = createNominatimGeocodeAdapter({clock});
  const workerScheduler = input.workerProcess?.scheduler ?? createTimeoutDeadlineScheduler(clock);
  const browserControls = createBrowserControlAdmissions(), acquireLogin = createParentLoginMutex();
  const browser = createWorkflowBrowserServer({ admission, clock, acquireLogin, scheduler: workerScheduler, config: resolved.config, secrets: protectedSecrets,
    duo: createDuoCredentialStore(admission, clock), leases: database.authority.duoCeremonyLeases, authorize: authorizeWorkflowBrowser({ snapshot: () => workers.pool.snapshot(), controlAdmitted: browserControls.admitted, database, resolve: id => READABLE_WORKFLOW_MODULES.find(module => module.descriptor.id === id)?.descriptor }),
    onFault: error => reportSupervisorFault(error instanceof Error ? error : new Error("Shared browser host failed", { cause: error })) });
  const spawnWorker = realWorkerProcessSpawner(input.lifetimeLock, nominatim, logWriter, { browser,
    ...(assistantAccess === undefined ? {} : { readOcrMode: () => assistantAccess.read().mode }) });
  const workers = composeWorkerPool({
    admission,
    sessionGeneration: context.profileEpoch,
    profileRoot: resolved.config.paths.browserProfileRoot,
    database,
    clock,
    scheduler: workerScheduler,
    maxWorkers: resolved.config.concurrency.defaultWorkers,
    ids, lifecycle,
    launch: input.workerProcess?.launch ?? productionWorkerLaunch(repoRoot, env, frontend === "vite-dev"),
    spawn: request => input.workerProcess?.spawn?.(request, spawnWorker) ?? spawnWorker(request),
    settleExit: member => { profile.runtime.activity.workerExited(admission, WorkerPoolMemberSchema.parse(member)); },
    onChange: () => { projection.reconcileWorkerAuthority(); },
    onFault: reportSupervisorFault,
    onStopChannelClosed: error => { void debugEvents.emit({ category: "worker", phase: "settled", correlationId: randomUUID(), area: "supervisor",
      reason: "stop-channel-closed", code: (error as NodeJS.ErrnoException).code }); },
    preflight: runtimePreflight,
    assertAssistantEffect, browserControl: browserControls.during,
  });
  return { workers, browser, nominatim, acquireLogin };
}
export type SupervisedDashboard = DashboardStartup & ReturnType<typeof superviseDashboard>;

export function bindSupervisor(ctx: SupervisedDashboard) {
  const { profile, workers, browser, requiredClosure, nominatim, stopLogWriter, custody } = ctx;
  profile.runtime.activity.bindSupervisor(profile.token, closingSharedBrowser(workers.pool, browser));
  const stopWorkerControl = requiredClosure(async () => {
    try {
      await closingSharedBrowser(workers.pool, browser).stopAll("shutdown");
      await nominatim.stop();
    } finally { await stopLogWriter(); }
  });
  custody.closeWorkerControl = stopWorkerControl;
  return { stopWorkerControl };
}

export function prepareArtifacts(ctx: SupervisedDashboard) {
  const { admission, lifecycle, ids } = ctx;
  const readableDescriptors = { resolve: (workflowId: string) => READABLE_WORKFLOW_MODULES.find(module => module.descriptor.id === workflowId)?.descriptor };
  const { writeResolution, artifacts } = prepareWriteSafety({ admission, lifecycle, readableDescriptors, ids });
  return { readableDescriptors, writeResolution, artifacts };
}
