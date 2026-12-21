import { randomUUID } from "node:crypto";
import { emitOptionalDiagnostic } from "../../../logs/debug-events.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { createAssistantActivityQuery } from "../../../assistant/activity.js";
import { createAssistantPlugins } from "../../../assistant/plugins/registry.js";
import { AssistantToolRefusal } from "../../../assistant/plugins/plugin.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import type { RunRecord } from "../../../../models/run/record.js";
import { PreflightAdmissionRefusal } from "../../../../rules/preflight/preflight-admission.js";
import { composeAssistant, createAssistantPluginDeps } from "./assistant.js";
import { readAssistantFailurePatterns } from "./assistant-failure-patterns.js";
import { createOcrSourceService } from "../../../runs/commands/ocr-source-service.js";
import type { RunRecordService } from "../../../runs/lifecycle/run-record-service.js";
import { createCommandBrowserManager } from "../../../runtime/browser/command-browser.js";
import { createTimeoutDeadlineScheduler } from "../../../runtime/scheduling/timeout-deadline-scheduler.js";
import { activeSettingsConfig, activeSettingsRuntimeIdentity } from "../../../runtime/settings/settings-runtime.js";
import { createDuoCredentialStore } from "../../../storage/configuration/duo-credential-store.js";
import { RuntimeSettingsRestartRequiredError } from "../../../storage/sqlite/settings-activation.js";
import { createSharePointWorkbookSync } from "../../../workbooks/sharepoint-sync.js";
import { WorkbookLibraryError } from "../../../workbooks/workbook-library-error.js";
import { createWorkbookLibraryService } from "../../../workbooks/workbook-library-service.js";

import { createAssistantSessionRead } from "./queue.js";
import { composeDataQueries } from "./data.js";
import { composeRerunValuesQuery } from "./rerun-values-query.js";
import { composeIntake } from "./intake.js";
import { composeNotificationRoutes, createHistoryNotificationTarget, notificationDescriptors } from "./notification-wiring.js";
import type { composeShell } from "./shell.js";
import type { CommandDashboard } from "./dashboard-commands.js";
import type { AssistantProposalGuard } from "../../../assistant/proposal-guard.js";

function guardRuns(ctx: CommandDashboard) {
  const { history, assertCurrent, database, reader } = ctx;
  const runs: AssistantProposalGuard["runs"] = (workflow, applying) => history.withAuthorityReadSnapshot(() => {
    assertCurrent();
    const plan = applying === undefined ? undefined : database.authority.startPlans.get(applying.startPlanId);
    const consumed = applying !== undefined && plan?.consumedBy?.commandId === applying.commandId ? plan : undefined;
    const belongsToStart = (row: RunRecord) => {
      if (consumed === undefined || row.sessionId === undefined) return false;
      const session = database.authority.runSessions.get(row.sessionId);
      return session?.origin.kind === "start-plan" && session.origin.startPlanId === consumed.startPlanId;
    };
    const rows: RunRecord[] = [];
    let cursor: Parameters<RunRecordService["list"]>[0]["cursor"];
    do {
      const page = reader.list({ workflow, disposition: "live", limit: 1000, ...(cursor === undefined ? {} : { cursor }) });
      if (page.state !== "listed") throw new AssistantToolRefusal("ASSISTANT_READ_STALE");
      rows.push(...page.rows.filter(row => !belongsToStart(row)));
      cursor = page.cursor;
    } while (cursor !== undefined);
    return rows;
  });
  return runs;
}

function proposalGuard(ctx: CommandDashboard) {
  const { assertCurrent, history, runtimePreflight, ocrReadiness, workers } = ctx;
  const guard: AssistantProposalGuard = {
    runs: guardRuns(ctx),
    receipt: runId => {
      assertCurrent();
      return history.withAuthorityReadSnapshot(() => history.authority.evidenceReceipts.findByRun(runId));
    },
    async preflight(descriptor, signal) {
      try {
        assertCurrent();
        const scope = runtimePreflight.currentScope(descriptor.id);
        await runtimePreflight.admission.prepare(scope, signal);
        signal.throwIfAborted();
        assertCurrent();
        const current = runtimePreflight.currentScope(descriptor.id);
        if (canonicalJsonStringify(current) !== canonicalJsonStringify(scope)) return {
          code: "RUN_START_READINESS_CHANGED", text: ERROR_CATALOG.RUN_START_READINESS_CHANGED.text,
        };
        const failure = runtimePreflight.admission.read(current).results.find(result => result.status === "fail");
        if (failure !== undefined) return { code: "RUN_START_READINESS_BLOCKED", text: failure.summary };
        if (descriptor.surfaces.uploadRun?.pdfInput !== undefined) await ocrReadiness.prepareOcrProvider(signal);
        const setupRefusal = workers.running(descriptor.id) ? undefined : workers.setupRefusal(descriptor.id);
        return setupRefusal === undefined ? undefined : { code: setupRefusal, text: ERROR_CATALOG[setupRefusal].text };
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof RuntimeSettingsRestartRequiredError) return {
          code: "PREFLIGHT_SETTINGS_RESTART_REQUIRED", text: ERROR_CATALOG.PREFLIGHT_SETTINGS_RESTART_REQUIRED.text,
        };
        if (!(error instanceof PreflightAdmissionRefusal)) throw error;
        return error.message === ERROR_CATALOG.PROVIDER_UNAVAILABLE.text ? { code: "PROVIDER_UNAVAILABLE", text: ERROR_CATALOG.PROVIDER_UNAVAILABLE.text }
          : { code: "RUN_START_READINESS_UNAVAILABLE", text: ERROR_CATALOG.RUN_START_READINESS_UNAVAILABLE.text };
      }
    },
  };
  return guard;
}

function dashboardQueries(ctx: CommandDashboard) {
  const { history, reader, clock, assertCurrent, notificationObserver, notificationReads, readLanes, debugEvents, runDetailDeps, samples, database, lifecycle, artifacts, artifactReader } = ctx;
  const notificationTarget = createHistoryNotificationTarget(history, reader, notificationDescriptors);
  const notifications = composeNotificationRoutes({ database: history, clock, lifecycle: reader, descriptors: notificationDescriptors, assertCurrent, notificationObserver, notificationTarget, notificationReads, readLanes,
    reportListReadFailure: () => { emitOptionalDiagnostic(() => debugEvents.emit({ category: "sse", phase: "failed",
      correlationId: randomUUID(), area: "notification-list", reason: "poll-read-failed" })); } });
  const nativeRerunValues = composeRerunValuesQuery(runDetailDeps, ctx.verifyOcrRerunPdf);
  const dataQueries = composeDataQueries(runDetailDeps, request => samples?.rerunValues(request) ?? nativeRerunValues(request));
  const ocrSources = createOcrSourceService({ database, reader: lifecycle, clock, artifacts, artifactReader, assertCurrent });
  return { notifications, dataQueries, ocrSources };
}

type Queries = CommandDashboard & ReturnType<typeof dashboardQueries>;
type Links = { workbooks: () => ReturnType<typeof createWorkbookLibraryService>; search: () => ReturnType<typeof composeShell>["search"] };

function serveAssistant(ctx: Queries, links: Links) {
  const { database, clock, lifecycle, runDetailDeps, assertCurrent, assistantFacts, notifications, context, readableDescriptors, commands, projection, readLanes, descriptors, assistantDescriptors, startPlans, dataQueries, ocrSources, debugEvents, assistantAccess, subscriptionAccount, resolved, captureSelectedModel, workerMembers, samples } = ctx;
  const { startupPending } = ctx.workerState;
  const attachment = (conversationId: string, id: string) => database.authority.assistantHistory.attachment(conversationId, id, clock.now().toISOString());
  const assistantPluginDeps = createAssistantPluginDeps({ database, runs: lifecycle, runDetail: runDetailDeps, assertCurrent, facts: assistantFacts,
    search: links.search, notifications: () => notifications, workbooks: links.workbooks, attachment, clock,
    edits: { apply: (context, work) => composedAssistant.applyEdit(context, work),
      notification: notificationId => database.authority.notifications.get(notificationId), workbooks: links.workbooks } });
  database.bindAssistantEpoch(() => context.profileEpoch);
  const assistantActivity = createAssistantActivityQuery({ database, clock, assertCurrent,
    workflowLabel: workflowId => readableDescriptors.resolve(workflowId)?.label });
  const composedAssistant: ReturnType<typeof composeAssistant> = composeAssistant({ database, workbooks: links.workbooks, executeEditCommand: command => commands.execute(command),
    crossCheck: { workbooks: links.workbooks, cancel: command => commands.submit(command) },
    chainStore: database.authority.assistantChains,
    watchStore: database.authority.assistantRunWatches,
    onRunChange: (runId, listener) => projection.onChange(change => {
      if (change.kind !== "runs" || change.runIds.some(id => id === runId)) listener();
    }),
    readPlugins: () => createAssistantPlugins(assistantPluginDeps, assistantActivity.readForModel,
      (input, signal) => readAssistantFailurePatterns(readLanes, input, signal), composedAssistant.watcher),
    starts: { descriptors, served: workflowId => assistantDescriptors.some(descriptor => descriptor.id === workflowId), plans: startPlans, runs: lifecycle,
      guard: proposalGuard(ctx),
      rerunValues: request => dataQueries.rerunValues(request), attachment, ocrSources: () => ocrSources, submit: command => commands.submit(command) },
    service: { debugEvents, account: assistantAccess?.account ?? subscriptionAccount, activity: assistantActivity,
      assertComposition: assertCurrent, actorId: resolved.config.actor.id, facts: assistantFacts,
      owner: () => { assertCurrent(); return { profileId: context.admission.profileBinding.profileId, epoch: context.profileEpoch }; },
      runReferenceLabel: (runId, version) => assistantPluginDeps.runReferenceLabel(runId, version),
      selectedModel: () => { const captured = captureSelectedModel(); return { preference: captured.view.preference, assertCurrent: captured.assertPreferenceCurrent }; },
      readModelPreference: () => captureSelectedModel().view,
      readSession: createAssistantSessionRead(readLanes, workerMembers, startupPending, samples),
      clock },
  });
  const assistant = assistantAccess === undefined ? composedAssistant.assistant : { ...composedAssistant.assistant, models: assistantAccess.models };
  return { composedAssistant, assistant };
}

export function dashboardServices(ctx: CommandDashboard, search: Links["search"]) {
  const { database, artifacts, intakeParser, intakeProjections, descriptors, clock, ids, admission, acquireLogin, assertCurrent, debugEvents, profile, startupCleanups, requiredClosure, selected, protectedSecrets, context, selectedModelEpoch } = ctx;
  const queries = dashboardQueries(ctx);
  const { composedAssistant, assistant } = serveAssistant({ ...ctx, ...queries }, { workbooks: () => workbookLibrary, search });
  const intake = composeIntake({ database, artifacts, parser: intakeParser, projections: intakeProjections, descriptors, clock, ids });
  const workbookCommands = createCommandBrowserManager({ admission, acquireLogin, leases: database.authority.duoCeremonyLeases,
    clock, scheduler: createTimeoutDeadlineScheduler(clock), recordEvidence: () => {
      assertCurrent();
      void debugEvents.emit({ category: "session", phase: "acquired", correlationId: randomUUID(), area: "workbook-sync",
        code: "sharepoint-authenticated", reason: "account-verified" });
    } });
  profile.runtime.activity.registerCommandActivity(profile.token, workbookCommands);
  startupCleanups.push(requiredClosure(async () => {
    workbookCommands.requestCancellation(selected);
    await workbookCommands.awaitCancellation();
  }));
  const workbookSync = createSharePointWorkbookSync({ commands: workbookCommands, protectedSecrets,
    createDuoSource: () => createDuoCredentialStore(admission, clock),
    captureConfiguration: () => {
      assertCurrent();
      const captured = database.withAuthorityReadSnapshot(() => ({ config: activeSettingsConfig(database.authority),
        identity: canonicalJsonStringify(activeSettingsRuntimeIdentity(database.authority)) }));
      return { config: captured.config, assertCurrent: () => {
        assertCurrent();
        if (profile.runtime.storage.selectedContext(profile.token) !== context || context.profileEpoch !== selectedModelEpoch
          || canonicalJsonStringify(activeSettingsRuntimeIdentity(database.authority)) !== captured.identity)
          throw new WorkbookLibraryError("WORKBOOK_SYNC_CONTEXT_CHANGED");
        context.assertCurrent();
      } };
    } });
  const workbookLibrary = createWorkbookLibraryService({ repository: database.authority.workbooks, clock, sync: workbookSync });
  const workbookReadPosition = database.changes.trackAuthorityTables([
    "workbook_library", "workbook_library_state", "workbook_payloads",
    "workbook_types", "workflow_workbook_selections",
  ]);
  return { ...queries, composedAssistant, assistant, intake, workbookLibrary, workbookReadPosition };
}
export type DashboardServices = CommandDashboard & ReturnType<typeof dashboardServices>;
