import { unusedWorkerPool } from "../../backend/unused-worker-pool.js";
import { createScriptedExecutor } from "../served-fixtures/seeded-scripted-executor.js";
import { SCRIPTED_WORKFLOWS, scriptedDescriptorOf } from "../served-fixtures/scripted-workflows.js";
import { taskStoreRegistry } from "../../../../../src/backend/app/registries/task-registry.js";
import { dataOriginViewsOf, gateNodeViewsOf, writeContractViewsOf } from "../../../../../src/backend/app/composition/dashboard/run-detail-descriptors.js";
import type { WorkerActivity } from "../../../../../src/backend/runtime/workers/worker-messages.js";
import type { AnyWorkflowDescriptor } from "../../../../../src/workflow-kit/workflow.js";
import { NO_INTAKE_PROJECTIONS } from "../../../fixtures/intake-kernel-seams.js";
import { UNSTORED_CONFIG_IDENTITY } from "../../../fixtures/intake-kernel-seams.js";
import { UNWIRED_INTAKE_PARSER } from "../../../fixtures/intake-kernel-seams.js";
import { sequentialIdFactory } from "../../../fixtures/phase1f-run-fixtures.js";
import { sqliteRunReader } from "../../canonical-run-reader.js";
import { personLookupDescriptor } from "../../registered-workflows.js";
import { CONFIG_FINGERPRINT } from "../served-fixtures/seeded-identity.js";
import { CONFIG_SNAPSHOT_ID } from "../served-fixtures/seeded-identity.js";
import { SEEDED_APP_VERSION } from "../served-fixtures/seeded-identity.js";
import { uuidOf } from "../served-fixtures/seeded-lifecycle.js";
import { createWorkbookLibraryService } from "../../../../../src/backend/workbooks/workbook-library-service.js";
import { WorkbookLibraryError } from "../../../../../src/backend/workbooks/workbook-library-error.js";
import { resolveConfigWithProvenance } from "../../../../../src/backend/app/config/resolve.js";
import { createCommandKernel } from "../../../../../src/backend/runs/commands/command-kernel.js";
import { createDashboardCommandService } from "../../../../../src/backend/runs/commands/command-service.js";
import { runQueuedSpanEvent } from "../../../../../src/backend/runs/commands/run-queued-span.js";
import { createStartPlanService } from "../../../../../src/backend/runs/commands/start-plan-service.js";
import { RunRecordService } from "../../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createRunQueueProjection } from "../../../../../src/backend/runs/projections/run-queue-projection.js";
import { createItemAttemptHistoryQuery } from "../../../../../src/backend/runs/queries/item-attempt-history.js";
import { createReceiptService } from "../../../../../src/backend/runs/trust/receipt-service.js";
import { createTimelineEmitter } from "../../../../../src/backend/storage/events/timeline-emitter.js";
import { AuthorityDatabase } from "../../../../../src/backend/storage/sqlite/authority-database.js";
import type { TimelineRepository } from "../../../../../src/models/events/timeline.js";
import type { DashboardAppDeps } from "../../../../../src/backend/transports/http/routes/api-types.js";
import { hostConfigFacts } from "../../../../../src/models/config/host-display.js";
import { ActorIdSchema as PublicationActorIdSchema } from "../../../../../src/rules/identity/ids.js";
import type { TestClock } from "../../../../../src/rules/time/clock.js";
import { protectedSecretSource } from "../../protected-secret-source.js";
import { createSettingsApplicationExecutor } from "../../../../../src/backend/runs/commands/settings-service.js";
import { createCredentialStore } from "../../synthetic-storage-admission.js";

export type ServiceInput = {
  liveSettings?: boolean;
  scripting?: Readonly<{ profilePath: string; reportWorker: (workerId: string, activity: WorkerActivity) => void }>;
  productWorkflows?: boolean;
  selectionServices?: Pick<DashboardAppDeps,"activity"|"search"|"xlsxExports"|"searchMetadataExports">;
  database: AuthorityDatabase; clock: TestClock; stateRoot: string; root: string;
  timeline: TimelineRepository;
  projection: ReturnType<typeof createRunQueueProjection>; spans: ReturnType<typeof createTimelineEmitter>;
  descriptors: {resolve: (workflowId: string) => AnyWorkflowDescriptor | undefined}; runIds: Record<string,string>;
};

function receiptReader({ database, clock, scripting, runIds }: ServiceInput) {
  const runReader = sqliteRunReader(database, clock);
  const trust = createReceiptService({ database, runReader, descriptors: scripting === undefined ? [personLookupDescriptor] : [personLookupDescriptor, ...SCRIPTED_WORKFLOWS.flatMap(script => [script.module, ...(script.children ?? [])]).map(module => module.descriptor).filter((descriptor, index, all) => descriptor.id !== personLookupDescriptor.id && all.findIndex(other => other.id === descriptor.id) === index)] });

  const doneReceipt = trust.ensureReceipt(runIds.doneRun);
  if (doneReceipt.output.length === 0) {
    throw new Error(
      `the seeded done run ${runIds.doneRun} derived an evidence receipt with no output fact; `
      + "the run-receipt-populated state photographs a queue row that states what the run produced",
    );
  }
  return { runReader, trust };
}

export function runDetails(input: ServiceInput) {
  const { database, timeline, scripting, stateRoot, projection } = input;
  const { runReader, trust } = receiptReader(input);
  const servedScripted = (workflowId: string) => {
    const descriptor = scriptedDescriptorOf(workflowId);
    return descriptor === undefined ? undefined : { ...descriptor, gateNodes: gateNodeViewsOf(descriptor),
      writeContracts: writeContractViewsOf(descriptor), dataOrigins: dataOriginViewsOf({ descriptor, stores: taskStoreRegistry.stores }) };
  };
  const runDetailDeps = { runReader, timeline,
    itemAttemptHistory: createItemAttemptHistoryQuery({ database, reader: runReader, descriptors: {
      resolve: (workflowId: string) => workflowId === personLookupDescriptor.id ? personLookupDescriptor
        : scripting === undefined ? undefined : scriptedDescriptorOf(workflowId),
    } }),
    stateRoot,
    projection,
    authority: {
      getRun: (runId: string) => database.authority.runs.get(runId),
      latestCheckpoint: (workflowId: string, itemId: string, nodeId: string) =>
        database.authority.runCheckpoints.latest(workflowId, itemId, nodeId),
      listCheckpoints: (workflowId: string, itemId: string) => database.authority.runCheckpoints.listByItem(workflowId, itemId),
      getWriteIntent: (writeIntentId: string) => database.authority.writeIntents.get(writeIntentId),
      listGateResults: (runId: string) => database.authority.gateResults.listByRun(runId),
    },
    descriptors: {
      resolve: (workflowId: string) => workflowId === personLookupDescriptor.id ? personLookupDescriptor
        : scripting === undefined ? undefined : servedScripted(workflowId),
    },
    canonical: {
      reader: runReader,
      database,
      descriptors: {
        resolve: (workflowId: string) =>
          (workflowId === personLookupDescriptor.id ? personLookupDescriptor : scripting === undefined ? undefined : scriptedDescriptorOf(workflowId)),
      },
    },
    trust,
  };
  return runDetailDeps;
}

function runServices({ database, clock, spans, scripting, descriptors }: ServiceInput) {
  const lifecycle = new RunRecordService({ database: database, clock: clock, ids: sequentialIdFactory("e"), ...(scripting === undefined ? {} : { resolveDescriptor: descriptors.resolve }), publishQueued: (run, publication) => {
      if (publication === undefined) throw new Error("command-created run lacks queue presentation");
      spans.emit(runQueuedSpanEvent({ run, ...publication, actorId: PublicationActorIdSchema.parse(publication.actorId) }));
    } });
  const library = createWorkbookLibraryService({ repository: database.authority.workbooks, clock,
    sync: { withDownload: () => { throw new WorkbookLibraryError("WORKBOOK_SYNC_LINK_REQUIRED"); } } });
  const scripted = scripting === undefined ? undefined : createScriptedExecutor({ database, clock, lifecycle, emitter: spans, library,
    profilePath: scripting.profilePath, reportWorker: scripting.reportWorker });
  const activeConfig = scripting === undefined ? undefined : database.authority.runtimeConfig.get();
  if (scripting !== undefined && activeConfig === undefined) throw new Error("the seeded authority holds no runtime config");
  return { lifecycle, library, scripted, activeConfig };
}

function commandKernel({ database, clock, descriptors, liveSettings, stateRoot, projection }: ServiceInput, lifecycle: RunRecordService) {
  const settingsChanges = new Set<() => void>();
  const resolveSettings = (value: unknown) => resolveConfigWithProvenance(value, hostConfigFacts({}), clock);
  const kernel = createCommandKernel({
    lifecycle: lifecycle,
    appVersion: SEEDED_APP_VERSION,
    configIdentity: UNSTORED_CONFIG_IDENTITY,
    intakeParser: UNWIRED_INTAKE_PARSER,
    intakeProjections: NO_INTAKE_PROJECTIONS,
    authority: { withAuthorityTransaction: (work) => database.withAuthorityTransaction(work), afterAuthorityCommit: publish => database.afterAuthorityCommit(publish) },
    ...(liveSettings === true ? {
      settings: createSettingsApplicationExecutor(resolveSettings, createCredentialStore({ stateRoot })),
      settingsCommitted: () => { for (const listener of [...settingsChanges]) listener(); },
    } : {}),
    clock,
    ids: sequentialIdFactory("d"),
    descriptors,
    writeResolution: {
      recheck: () => {
        throw new Error("write resolution is not wired in the mock seed");
      },
      resolveAbsent: () => {
        throw new Error("write resolution is not wired in the mock seed");
      },
    },
    workerRuntime: { pool: unusedWorkerPool() },
  });
  const commands = createDashboardCommandService({ kernel, projection });
  return { commands, settingsChanges, resolveSettings };
}

export function commandServices(input: ServiceInput) {
  const { database, clock, descriptors, scripting } = input;
  const services = runServices(input);
  const { lifecycle, library, activeConfig } = services;
  const kernel = commandKernel(input, lifecycle);
  const startPlans = createStartPlanService({
    authority: { withAuthorityTransaction: (work) => database.withAuthorityTransaction(work) },
    authorityRead: database,
    descriptors,
    clock,
    ...(scripting === undefined ? {} : { workbooks: library, protectedSecrets: protectedSecretSource({ profileName: "Synthetic Timekeeper" }) }),
    ids: scripting === undefined ? { uuid: () => uuidOf(8000) } : sequentialIdFactory("8"),
    planTtlMs: 10 * 60 * 1000,
    configFingerprint: activeConfig?.configFingerprint ?? CONFIG_FINGERPRINT,
    configSnapshotId: activeConfig?.configSnapshotId ?? CONFIG_SNAPSHOT_ID,
    plannedBy: "local-operator",
  });
  return { ...services, ...kernel, startPlans };
}
