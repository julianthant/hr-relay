import { resolveWriteCommandTarget } from "../../../runs/commands/write-command-target.js";
import { randomUUID } from "node:crypto";
import { parseCommand } from "../../../../rules/commands/parse-command.js";
import { assistantSurfaceCoverage, startAssistantHistoryCleanup } from "./assistant.js";
import { AuthoritySourceClosureUnprovedError } from "../../../storage/source-closure.js";
import { CHATGPT_OCR_MODEL, createChatGptOcrPageTest } from "../../../processing/providers/chatgpt-ocr-adapter.js";
import { createWorkerCommandResultQuery } from "../../../runs/queries/worker-command-result.js";
import { createResumeCommandResultQuery } from "../../../runs/queries/resume-command-result.js";
import { createRetryCommandResultQuery } from "../../../runs/queries/retry-command-result.js";
import { createIntakeCommandResultQuery } from "../../../runs/queries/intake-command-result.js";
import { createPreflightReportService } from "../../../runtime/preflight/report-service.js";
import { startDashboardHttpServer, type DashboardHttpServer } from "../../../transports/http/http-server.js";
import { createSoloRequestIdentityCheckpoint } from "../../../transports/http/request-identity.js";
import { createDashboardApp, type DashboardAppDeps } from "../../../transports/http/routes/api.js";
import { DESCRIPTORS } from "../../registries/workflow-registry.js";
import { RuntimeCustodyUncertainError } from "../../../storage/maintenance/startup-person-stores.js";

import type { composeShell } from "./shell.js";
import { composeStorage } from "./storage.js";
import { startNotificationPolling } from "./notifications.js";
import type { DashboardServices } from "./dashboard-services.js";

type Http = DashboardServices & { shell: ReturnType<typeof composeShell> };

function accountRoutes(ctx: Http) {
  const { debugEvents, lifecycle, assistant, assistantAccess, ocrAccount, clock, assertCurrent, chatGptAccount, notifications, staticBundle, input, resolved, preflightAuthority, runtimePreflight } = ctx;
  const routes: Pick<DashboardAppDeps, "debugEvents" | "debugReportRunReader" | "assistant" | "assistantAccess" | "chatGptOcrModel" | "chatGptOcrTest" | "chatGptAccount" | "notifications" | "staticBundle" | "requestIdentity" | "preflight"> = {
    debugEvents,
    debugReportRunReader: lifecycle,
    assistant,
    ...(assistantAccess === undefined ? {} : { assistantAccess }),
    chatGptOcrModel: CHATGPT_OCR_MODEL,
    chatGptOcrTest: createChatGptOcrPageTest({ account: ocrAccount, clock, model: CHATGPT_OCR_MODEL, assertCurrent }),
    chatGptAccount: {
      readStatus: () => { assertCurrent(); return chatGptAccount.readStatus(); },
      checkStatus: async (signal, options) => { assertCurrent();
        const result = await (options?.ocrModel === undefined ? chatGptAccount : ocrAccount).checkStatus(signal, options);
        assertCurrent(); return result; },
      signIn: async fields => { assertCurrent(); const result = await chatGptAccount.signIn(fields); assertCurrent(); return result; },
      signOut: async () => { assertCurrent(); const result = await chatGptAccount.signOut(); assertCurrent(); return result; },
    },
    notifications,
    ...(staticBundle === undefined ? {} : { staticBundle }),
    requestIdentity: { identify: request => {
      if (input.applicationTransport === undefined) assertCurrent();
      else input.applicationTransport.consumeAdmission(request);
      return createSoloRequestIdentityCheckpoint(resolved.config.actor).identify(request);
    } },
    preflight: createPreflightReportService({ dashboard: preflightAuthority, runtime: runtimePreflight, clock }),
  };
  return routes;
}

function retryCommandResult(ctx: Http): NonNullable<DashboardAppDeps["retryCommandResult"]> {
  return {
    hasCurrentSessionCredential: request => ctx.input.applicationTransport?.hasCurrentSessionCredential(request) === true,
    read: createRetryCommandResultQuery(ctx.database, ctx.lifecycle, ctx.readableDescriptors),
  };
}

export function dashboardApp(ctx: Http) {
  const { shell, projection, runDetailDeps, dataQueries, trustReads, commands, composedAssistant, database, samples, protectedSettingsAuthority, assertCurrent, startPlans, applicationLifecycle, intake, ocrSources, descriptors, workbookLibrary, workbookReadPosition, settingsBoundary, context, admission, repoRoot, stateRoot, backupDirectory, clock, backupServiceState, runHistory, confirmedHistoryCommand, explorerBoundary, activity, activityPopulation } = ctx;
  const app = createDashboardApp({
    ...accountRoutes(ctx),
    ...shell,
    projection,
    runDetail: runDetailDeps, data: dataQueries,
    diagnosticBundles: trustReads.diagnosticBundles,
    explainReleaseLookup: trustReads.explainReleaseLookup,
    commands: { ...commands, async submit(command) {
      const result = await commands.submit(command);
      if (result.state === "applied") {
        const accepted = parseCommand(command);
        if (accepted.family === "run" && accepted.type === "cancel") {
          const { runId } = accepted.target;
          if (result.affectedTargets.some(target => target.family === "run" && target.runId === runId)) composedAssistant.chains?.stopRun(runId);
        }
      }
      return result;
    } },
    resolveWriteCommand: request => resolveWriteCommandTarget(request, database.authority),
    commandJournal: database.authority.commands,
    ...(samples === undefined ? {} : { refuseSampleCommand: samples.refuseRun }),
    protectedCommandAcceptedAt: (commandId) => protectedSettingsAuthority.acceptedAt(commandId),
    bulkCommandAcceptances: {
      withTransaction: (work) => database.withAuthorityTransaction((repositories) => {
        assertCurrent(); const result = work({ get: repositories.commands.getBulk, insert: repositories.commands.acceptBulk }); assertCurrent(); return result; }),
    },
    startPlans,
    applicationLifecycle,
    intake,
    ocr: ocrSources,
    intakeCommandResult: createIntakeCommandResultQuery(database),
    workerCommandResult: createWorkerCommandResultQuery(database, descriptors),
    resumeCommandResult: createResumeCommandResultQuery(database),
    retryCommandResult: retryCommandResult(ctx),
    workbooks: { library: workbookLibrary, workflows: shell.bootstrap.modules.map(module => module.descriptor),
      withReadPosition: serve => database.withAuthorityReadSnapshot(() => {
        assertCurrent(); const response = serve(workbookReadPosition()); assertCurrent(); return response; }),
    },
    ...settingsBoundary.routes,
    ...composeStorage({ credentials: context.credentials, admission, repoRoot, stateRoot, backupDirectory, clock, serviceState: () => backupServiceState }),
    runHistory: { clear: request => runHistory.clear(confirmedHistoryCommand(request)),
      check: request => runHistory.check(confirmedHistoryCommand(request)) },
    ...explorerBoundary,
    activity, activityPopulation,
  });
  const assistantSurface = assistantSurfaceCoverage(app.routes);
  return { app, assistantSurface };
}

type Mounted = Http & ReturnType<typeof dashboardApp>;

export function recoverWatches(ctx: Mounted) {
  const { database, clock, composedAssistant } = ctx;
  database.authority.assistantHistory.settleInterrupted(clock.now().toISOString());
  composedAssistant.chains?.settleInterrupted();
  database.authority.assistantHistory.reclaimExpired(clock.now().toISOString());
  const watchRevision = database.changes.trackAuthorityTables(["runs", "deleted_runs", "commands", "write_attempts", "assistant_run_watches", "assistant_messages", "assistant_conversations"], "poll-hint");
  let observedWatchRevision: number | undefined;
  const reconcileWatches = () => {
    const revision = watchRevision();
    if (revision === undefined || revision === observedWatchRevision) return;
    composedAssistant.watcher?.reconcile();
    observedWatchRevision = revision;
  };
  reconcileWatches();
  return reconcileWatches;
}

export async function listen(ctx: Mounted) {
  const { input, clock, debugEvents, app, reportDashboardTransferFault, custody, startupCleanups, requiredClosure, dashboardPreflightRunners } = ctx;
  const startHttpServer = input.httpServerStarter ?? startDashboardHttpServer;
  const observation = { clock, debugEvents };
  const server: DashboardHttpServer = input.applicationTransport === undefined ? await startHttpServer({
    app,
    port: input.backendPortOverride ?? input.isolation.backendPort,
    onTransferError: reportDashboardTransferFault,
    observation,
  }) : { port: input.applicationTransport.listener.port,
    close: input.applicationTransport.listener.mount(app, input.applicationTransport.accepts, observation).close };
  custody.transportClosed = false;
  startupCleanups.push(requiredClosure(async () => {
    const failures: unknown[] = [];
    try { await server.close(); custody.transportClosed = true; } catch (error) { failures.push(error); }
    if (failures.length > 0) throw new RuntimeCustodyUncertainError(failures);
  }));
  dashboardPreflightRunners.markBackendOwned(server.port);
  return server;
}

export function observeDashboard(ctx: Mounted, reconcileWatches: () => void) {
  const { input, startWorkerCapacity, workers, configSnapshotId, clock, database, notificationObserver, notifications, startupCleanups, debugEvents, requiredClosure, composedAssistant } = ctx;
  if (!input.copySignin?.skipQueuedRestore) startWorkerCapacity.restore(workers.queuedWorkflows(DESCRIPTORS.map(descriptor => descriptor.id)), configSnapshotId, clock.now());
  const gateParkTimer = startNotificationPolling(database, clock, notificationObserver, notifications.pollList);
  startupCleanups.push(() => clearInterval(gateParkTimer));
  const historyTimer = startAssistantHistoryCleanup(() => { database.authority.assistantHistory.reclaimExpired(clock.now().toISOString()); }, error => {
    const event = { category: "worker", phase: "failed", correlationId: randomUUID(), area: "assistant-history-cleanup", code: "ASSISTANT_HISTORY_CLEANUP_FAILED",
      reason: error instanceof RuntimeCustodyUncertainError || error instanceof AuthoritySourceClosureUnprovedError ? "custody-unproved" : "cleanup-failed" };
    void debugEvents.emit(event);
    input.workerProcess?.faultSink?.(JSON.stringify(event));
  });
  startupCleanups.push(() => clearInterval(historyTimer));
  const watchTimer = setInterval(() => {
    try { reconcileWatches(); }
    catch { void debugEvents.emit({ category: "worker", phase: "failed", correlationId: randomUUID(), area: "assistant-run-watcher", reason: "watch-reconcile-failed" }); }
  }, 1000);
  watchTimer.unref();
  startupCleanups.push(() => clearInterval(watchTimer));
  startupCleanups.push(requiredClosure(composedAssistant.assistant.closeQueuedTurns));
  composedAssistant.assistant.resumeQueuedTurns();
  return { gateParkTimer, historyTimer, watchTimer };
}
