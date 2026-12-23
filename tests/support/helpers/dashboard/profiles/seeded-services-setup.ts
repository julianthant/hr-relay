import { lifecycleModel } from "../../backend/lifecycle-model.js";
import { createTestTrustNotifications as createTrustNotifications } from "../../backend/notification-composition-world.js";
import { resolveWriteCommandTarget } from "../../../../../src/backend/runs/commands/write-command-target.js";
import { readRunPanel } from "../../../../../src/backend/runs/queries/run-detail.js";
import { UNOBSERVED_BACKFILL_GAP_NOTIFIER } from "../../../fixtures/dashboard-stream-seams.js";
import { registeredExplorerQueryDeps } from "../../../fixtures/explorer-seams.js";
import { UNWIRED_INTAKE_SERVICE } from "../../../fixtures/intake-kernel-seams.js";
import { sequentialIdFactory } from "../../../fixtures/phase1f-run-fixtures.js";
import { healthyDashboardPreflightExecutor } from "../../../fixtures/preflight-seams.js";
import { healthyDashboardPreflightReport } from "../../../fixtures/preflight-seams.js";
import { personLookupDescriptor } from "../../registered-workflows.js";
import { syntheticStateRoot } from "../../synthetic-storage-admission.js";
import { CONTRACT_FINGERPRINT } from "../served-fixtures/seeded-identity.js";
import { SEEDED_APP_VERSION } from "../served-fixtures/seeded-identity.js";
import { join } from "node:path";
import { composeNotificationPublications, composeNotificationRoutes } from "../../../../../src/backend/app/composition/dashboard/notification-wiring.js";
import { ocrHostRun } from "../../../../../src/backend/runs/queries/ocr-record-members.js";
import { createNotificationTargetQuery } from "../../../../../src/backend/runs/queries/notifications.js";
import type { AssistantService } from "../../../../../src/backend/assistant/service.js";
import { AssistantHistoryOperationSchema } from "../../../../../src/models/dashboard/assistant.js";
import { composeActivity } from "../../../../../src/backend/app/composition/dashboard/activity.js";
import { projectWorkbookCompatibilityFromRepository } from "../../../../../src/backend/workbooks/workbook-library-service.js";
import { descriptorSetHash, READABLE_WORKFLOW_MODULES, WORKFLOW_MODULES } from "../../../../../src/backend/app/registries/workflow-registry.js";
import { createApplicationLifecycle } from "../../../../../src/backend/runs/lifecycle/application-lifecycle.js";
import { createCalendarQuery } from "../../../../../src/backend/runs/queries/calendar.js";
import { createCrossDateSearchService } from "../../../../../src/backend/runs/queries/search.js";
import { createProtectedSettingsRuntimeReader, readSettings } from "../../../../../src/backend/runtime/settings/settings-runtime.js";
import { createTransactionHistory } from "../../../../../src/backend/storage/sqlite/transaction-history.js";
import { createSoloRequestIdentityCheckpoint } from "../../../../../src/backend/transports/http/request-identity.js";
import type { DashboardAppDeps } from "../../../../../src/backend/transports/http/routes/api-types.js";
import { createDashboardApp } from "../../../../../src/backend/transports/http/routes/api.js";
import { createDashboardStreamHub } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { initialProtectedStoreRecord } from "../../../../../src/models/config/protected-settings.js";
import { initialSettingsFileRecord, settingsRuntimeIdentity } from "../../../../../src/models/config/settings.js";
import { defineWorkflowRole } from "../../../../../src/workflow-kit/validation/module-role.js";
import { buildSettingsEditor, type SettingsEditorQueryDeps } from "../../../../../src/backend/runs/queries/settings-editor.js";
import { failureStatus } from "../../../../../src/backend/transports/http/routes/failure-status.js";
import { commandServices, runDetails, type ServiceInput } from "./seeded-run-services.js";
import { logServerStep } from "../../../../smoke/read-times.js";

type Setup = {
  createFixtureDashboardApp: (before: Omit<DashboardAppDeps, "settingsEditor" | "storage" | "explorer">, after: Pick<DashboardAppDeps, "settingsEditor" | "storage" | "explorer">) => ReturnType<typeof createDashboardApp>;
};

function logDayReads(projection: ServiceInput["projection"]) {
  const read = projection.requestDashboardDay.bind(projection);
  projection.requestDashboardDay = (day, request) => {
    logServerStep(`day read starts counts=${String(request?.monthCountsFollowup === true)}`);
    const reply = read(day, request);
    logServerStep("day read ends");
    return reply;
  };
}

type Commands = ReturnType<typeof commandServices>;
type Details = ReturnType<typeof runDetails>;

function productServices({ database, clock, descriptors, productWorkflows }: ServiceInput, { library, lifecycle }: Commands) {
  const modules = productWorkflows === true
    ? READABLE_WORKFLOW_MODULES.filter(module => WORKFLOW_MODULES.some(publicModule => publicModule === module) || module.descriptor.capabilities?.review === true)
    : [{ descriptor: personLookupDescriptor, role: defineWorkflowRole({ kind: "standalone" }) }];
  const strictDescriptors = { resolve: (id: string) => { const descriptor = descriptors.resolve(id); if (descriptor === undefined) throw new Error(`seeded-descriptor-missing:${id}`); return descriptor; } };
  const trustNotifications = productWorkflows === true ? createTrustNotifications({ database, clock, ids: sequentialIdFactory("b"), reader: lifecycle }) : undefined;
  const productAppDeps = ({ observer }: NonNullable<typeof trustNotifications>) => {
    const notificationTarget = createNotificationTargetQuery({ descriptors, get: database.authority.notifications.get, read: id => lifecycle.read(id), failure: database.authority.failures.get,
      host: run => database.withAuthorityReadSnapshot(() => ocrHostRun(database.authority, run)),
      command: commandId => database.authority.commands.readForNotice(commandId),
      bulk: bulkCommandId => { const acceptance = database.authority.commands.getBulk(bulkCommandId); return acceptance === undefined ? undefined : { acceptance, children: database.authority.commands.listBulkChildren(bulkCommandId) }; } });
    const profileId = "00000000-0000-4000-8000-000000000001";
    const assistant: AssistantService = {
      respond: () => Promise.resolve({ kind: "result", result: { state: "no-reply", reason: "ASSISTANT_UNAVAILABLE", canRetry: false, turn: null } }),
      modelPreference: () => ({ profileId, epoch: 1, revision: 1, preference: { slug: "gpt-5.4", effort: "medium" } }),
      historyView: () => { const now = clock.now().toISOString(); return { ...database.authority.assistantHistory.list(now), needsYou: database.authority.assistantProposals.needsYou(now) }; },
      conversation: id => { const view = database.authority.assistantHistory.conversation(id, clock.now().toISOString()); return view && { ...view, sessions: [] }; },
      history: input => database.authority.assistantHistory.apply(AssistantHistoryOperationSchema.parse(input), clock.now().toISOString()),
    };
    return {
      notifications: composeNotificationRoutes({ database, clock, lifecycle, descriptors: strictDescriptors, assertCurrent: () => undefined, notificationObserver: observer, notificationTarget }),
      workbooks: { library, workflows: modules.map(module => module.descriptor) },
      assistant,
    };
  };
  const productDeps: Partial<ReturnType<typeof productAppDeps>> = trustNotifications === undefined ? {} : productAppDeps(trustNotifications);
  const notificationRoutes = productDeps.notifications;
  return { modules, strictDescriptors, trustNotifications, productDeps, notificationRoutes };
}

type Product = ReturnType<typeof productServices>;

function streamServices(input: ServiceInput, commands: Commands, product: Product, runDetailDeps: Details) {
  const { database, clock, projection, liveSettings } = input;
  const { lifecycle, settingsChanges, resolveSettings } = commands;
  const { trustNotifications, notificationRoutes, strictDescriptors } = product;
  const settingsEditor: SettingsEditorQueryDeps = {
    protectedSettings: createProtectedSettingsRuntimeReader({ read: initialProtectedStoreRecord }),
    settings: {
      read: () => {
        const record = liveSettings === true ? readSettings(database.authority) : initialSettingsFileRecord();
        return { record, runtimeStatus: { state: "current", identity: settingsRuntimeIdentity(record, resolveSettings(record.settings).fingerprint) } };
      },
    },
    environment: {},
    clock,
  };
  logDayReads(projection);
  const hub = createDashboardStreamHub({
    projection, backfillGaps: trustNotifications?.backfillGapNotifier ?? UNOBSERVED_BACKFILL_GAP_NOTIFIER,
    runPanels: { read: async (runId, signal) => {
      logServerStep("logs read starts");
      const panel = await readRunPanel(runDetailDeps, runId, signal);
      logServerStep("logs read ends");
      return panel;
    }, describeRefusal: failureStatus },
    ...(trustNotifications === undefined || notificationRoutes === undefined ? {} : {
      notificationPublications: composeNotificationPublications({
        database, clock, lifecycle, descriptors: strictDescriptors, notificationInbox: trustNotifications.inbox, target: notificationRoutes.target }),
      notificationList: notificationRoutes.streamList,
      notificationStatus: { read: () => notificationRoutes.status(), onChange: listener => trustNotifications.observer.onStatusChange(listener) },
    }),
    ...(liveSettings === true ? { settings: { read: () => buildSettingsEditor(settingsEditor),
      onChange: (listener: () => void) => { settingsChanges.add(listener); return () => { settingsChanges.delete(listener); }; } } } : {}),
  });
  return { settingsEditor, hub };
}

function appRoutes(input: ServiceInput, product: Product): Omit<DashboardAppDeps, "settingsEditor" | "storage" | "explorer" | "runDetail" | "commands" | "startPlans" | "hub" | "calendar" | "search" | "activity" | "activityPopulation" | "xlsxExports" | "searchMetadataExports"> {
  const { database, clock, projection } = input;
  const { modules, productDeps } = product;
  return {
    ...productDeps,
    requestIdentity: createSoloRequestIdentityCheckpoint({
      id: "local-operator",
      label: "Local operator",
    }),
    intake: UNWIRED_INTAKE_SERVICE,
    resolveWriteCommand: request => resolveWriteCommandTarget(request, database.authority),
    commandJournal: database.authority.commands,
    protectedCommandAcceptedAt: () => { throw new Error("seeded BFF has no credential command authority"); },
    bulkCommandAcceptances: {
      withTransaction: (work) => database.withAuthorityTransaction((repositories) =>
        work({ get: repositories.commands.getBulk, insert: repositories.commands.acceptBulk })),
    },
    preflight: { ...healthyDashboardPreflightExecutor(clock), read: () => ({ state: "present" as const, report: healthyDashboardPreflightReport(clock) }) },
    applicationLifecycle: createApplicationLifecycle({ database, model: lifecycleModel(database),
      requestQuit: () => { throw new Error("seeded fixture cannot quit the process"); },
      onFailure: error => { throw error; },
    }),
    bootstrap: {
      appVersion: SEEDED_APP_VERSION,
      clock,

      modules,
      descriptorSetHash: descriptorSetHash([CONTRACT_FINGERPRINT]),
      settingsSchemaHash: descriptorSetHash(["settings-schema"]),
      projection,
      actorLabel: () => "Fixture Operator",
      authorityMeta: () => database.getMeta(),
      workbookCompatibility: workflows => projectWorkbookCompatibilityFromRepository(database.authority.workbooks, workflows),
      preflightReport: () => healthyDashboardPreflightReport(clock),
    },
    projection,
  };
}

function storageRoutes({ stateRoot, root, clock }: ServiceInput, settingsEditor: SettingsEditorQueryDeps): Pick<DashboardAppDeps, "settingsEditor" | "storage" | "explorer"> {
  return {
    settingsEditor,
    storage: {
      admission: syntheticStateRoot(stateRoot),
      doctorOptions: {
        stateRootTrustAnchor: root,
        stateRoot,
        authorityPath: join(stateRoot, "state.db"),
        backupDirectory: join(stateRoot, "backups", "authority"),
        busyTimeoutMs: 1000,
      },
      clock,
      serviceState: () => ({
        state: "never-run",
        reason: "the seeded adapter runs no backup lane",
      }),
    },
    explorer: registeredExplorerQueryDeps(clock, descriptorSetHash([CONTRACT_FINGERPRINT])),
  };
}

export function createSeededServicesSetup({ createFixtureDashboardApp }: Setup) {
  function composeSeededServices(input: ServiceInput) {
    const { database, clock, descriptors, selectionServices } = input;
    const runDetailDeps = runDetails(input);
    const services = commandServices(input);
    const { commands, startPlans, scripted, lifecycle } = services;
    const product = productServices(input, services);
    const { trustNotifications } = product;
    const { settingsEditor, hub } = streamServices(input, services, product, runDetailDeps);
    const app = createFixtureDashboardApp({
      ...appRoutes(input, product),
      calendar: createCalendarQuery(database.dashboard, clock),
      search: createCrossDateSearchService({
        clock,
        sourceIdentity: database.backup.getSourceDatabaseIdentity(),
        cursorSigningKey: new Uint8Array(32).fill(0x50),
        descriptors,
        authority: {
          readSnapshot: (read) => database.withAuthorityReadSnapshot(() => read({
            authorityGeneration: database.getMeta().authorityGeneration,
            searchRuns: (input) => database.authority.runs.search(input),
          })),
        },
      }),
      ...composeActivity({database,clock,descriptors,ledger:createTransactionHistory(database.authority)}),
      ...selectionServices,
      runDetail: runDetailDeps,
      commands,
      startPlans,
      hub,
      ...(scripted === undefined ? {} : { ocr: scripted.ocrSources }),
    }, storageRoutes(input, settingsEditor));
    return { app, hub, scripted, lifecycle, notificationInbox: trustNotifications?.inbox };
  }
  return { composeSeededServices };
}
