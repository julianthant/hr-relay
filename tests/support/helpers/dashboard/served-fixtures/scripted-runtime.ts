import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { taskStoreRegistry } from "../../../../../src/backend/app/registries/task-registry.js";
import { WorkbookReferenceReadRequestSchema } from "../../../../../src/models/processing/workbooks/read-reference.js";
import { createWorkbookLibraryAdapter } from "../../../../../src/backend/processing/providers/workbook-library-adapter.js";
import { createOcrReviewAdapter } from "../../../../../src/backend/processing/providers/ocr-review-adapter.js";
import { createOcrApprovedSnapshotAdapter } from "../../../../../src/backend/processing/providers/ocr-approved-snapshot-adapter.js";
import { createOcrSourceService } from "../../../../../src/backend/runs/commands/ocr-source-service.js";
import { createApprovedOcrRecordReader } from "../../../../../src/backend/runs/lifecycle/approved-ocr-records.js";
import { createOcrCheckpointPublication } from "../../../../../src/backend/runs/lifecycle/ocr-checkpoint-publication.js";
import { createServerVerifiedArtifactReader } from "../../../../../src/backend/storage/artifacts/server-verified-artifact-reader.js";
import { createRunWorkbookService } from "../../../../../src/backend/runs/workbooks.js";
import { createDurableChildRunExecutor } from "../../../../../src/backend/runtime/execution/durable-child-executor.js";
import { executeClaimedRun } from "../../../../../src/backend/runtime/execution/run-executor.js";
import type { ChatGptOcrAdapter } from "../../../../../src/backend/processing/providers/provider-client.js";
import type { RunRecord } from "../../../../../src/models/run/record.js";
import { deriveSchemaHash } from "../../../../../src/models/validation/schema-bound-value.js";
import { WorkerActivitySchema, type WorkerActivity } from "../../../../../src/backend/runtime/workers/worker-messages.js";
import { WorkerSessionManager, withBoundRunConfigFingerprint } from "../../../../../src/backend/runtime/workers/worker-sessions.js";
import { createContentAddressedArtifactWriter } from "../../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { createArtifactSinkProjector } from "../../../../../src/backend/storage/artifacts/artifact-sink-projector.js";
import { createXlsxRetentionSink } from "../../../../../src/backend/storage/artifacts/xlsx-retention-sink.js";
import { i9CheckTrackerTable } from "../../../../../src/rules/i9-check/workbook.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import { createNamedFileOutputSink } from "../../../../../src/backend/storage/artifacts/named-file-output-sink.js";
import { createWriteSequencer } from "../../../../../src/backend/runtime/writes/write-sequencer.js";
import { requireLifecycleApplied, workerRunLifecyclePort, type RunRecordService } from "../../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createNoteTimelineWriter } from "../../../../../src/backend/storage/events/note-timeline-writer.js";
import type { createTimelineEmitter } from "../../../../../src/backend/storage/events/timeline-emitter.js";
import type { AuthorityDatabase } from "../../../../../src/backend/storage/sqlite/authority-database.js";
import type { WorkbookLibraryService } from "../../../../../src/backend/workbooks/workbook-library-service.js";
import { WorkerIdSchema, WorkflowIdSchema } from "../../../../../src/rules/identity/ids.js";
import type { TestClock } from "../../../../../src/rules/time/clock.js";
import { defineTaskStoreRegistry } from "../../../../../src/workflow-kit/task-registry.js";
import { workflowProjections } from "../../../../../src/workflow-kit/workflow.js";
import { sequentialIdFactory } from "../../../fixtures/phase1f-run-fixtures.js";
import { testAdmittedWorker } from "../../../fixtures/run-lifecycle-fixtures.js";
import { syntheticStateRoot } from "../../synthetic-storage-admission.js";
import { duoCeremonyGatesOver } from "../../duo-ceremony-fixtures.js";
import { ManualScheduler, recordingLogger, sessionFactoryHarness } from "../../phase1f-executor-harness.js";
import { I9_CHECK_START_SCRIPT, scriptedDescriptorOf, type RecordedWrite, type ScriptWorld, type ScriptedWorkflow } from "./scripted-workflows.js";

export type ExecutorDeps = Readonly<{
  database: AuthorityDatabase;
  clock: TestClock;
  lifecycle: RunRecordService;
  emitter: ReturnType<typeof createTimelineEmitter>;
  library: WorkbookLibraryService;

  profilePath: string;

  reportWorker: (workerId: string, activity: WorkerActivity) => void;
}>;
export type ScriptedOutcome = Awaited<ReturnType<typeof executeClaimedRun>>;
export type Runtime = Readonly<{ execute: (runId: string) => Promise<ScriptedOutcome>; close: () => Promise<void> }>;

export function scriptStorage(deps: ExecutorDeps) {
  const { database, clock, lifecycle } = deps;
  const stateRoot = dirname(deps.profilePath);
  const documentsDirectory = join(stateRoot, "published-documents");
  const admission = syntheticStateRoot(stateRoot);
  const artifacts = createContentAddressedArtifactWriter({ admission });
  const artifactProjector = createArtifactSinkProjector({ authority: database.authority, clock,
    withAuthorityTransaction: work => database.withAuthorityTransaction(work), lockDir: join(stateRoot, "scratch", "artifact-sinks"),
    sinks: { "documents-file": createNamedFileOutputSink({ artifacts, documentsDirectory: () => documentsDirectory }),
      "xlsx-retention": createXlsxRetentionSink({ artifacts, workbookPath: () => join(documentsDirectory, "i9-check-tracker.xlsx"), view: i9CheckTrackerTable }) } });
  const artifactReader = createServerVerifiedArtifactReader({ admission });
  const ids = sequentialIdFactory("9");
  const runWorkbooks = createRunWorkbookService({ database, clock, resolveDescriptor: scriptedDescriptorOf });
  const sources = createOcrSourceService({ database, reader: lifecycle, clock, artifacts, artifactReader, assertCurrent: () => admission.assertProfileRuntime() });
  return { documentsDirectory, admission, artifacts, artifactProjector, ids, runWorkbooks, sources };
}

type RuntimeContext = {
  deps: ExecutorDeps;
  storage: ReturnType<typeof scriptStorage>;
  world: ScriptWorld;
  active: () => { execId: string };
  heldNode: (runId: string) => string;
  recorded: RecordedWrite[];
};

function workerFor({ deps, storage, world }: RuntimeContext, script: ScriptedWorkflow) {
  const { database, clock, lifecycle } = deps;
  const { ids } = storage;
  const descriptor = script.module.descriptor;
  const tree = [script.module, ...(script.children ?? [])].map(module => module.descriptor);
  const poolIndex = Math.max(0, ...database.authority.workerSlots.active(descriptor.id).map(slot => slot.poolIndex)) + 1;
  const slot = testAdmittedWorker(database, clock, { path: deps.profilePath, workflow: descriptor.id, poolIndex,
    browserSystems: [...new Set(tree.flatMap(member => workflowProjections(member).systems))] }).member;
  deps.reportWorker(slot.workerId, WorkerActivitySchema.parse({ state: "idle" }));
  const scheduler = new ManualScheduler(clock);
  const overrides = script.stores?.(world) ?? [];
  const entries = [...taskStoreRegistry.stores.filter(store => !overrides.some(override => override.namespace === store.namespace)), ...overrides];
  const tasks = entries.flatMap(store => Object.values(store.tasks));
  const stores = overrides.length === 0 ? taskStoreRegistry : defineTaskStoreRegistry(entries, { scenarioIds: [...new Set(tasks.flatMap(task => task.contract.scenarios))],
    tasks: tasks.map(task => ({ id: task.contract.id, effect: task.contract.effect })) });
  const manager = new WorkerSessionManager({ workerId: WorkerIdSchema.parse(slot.workerId), workflowId: WorkflowIdSchema.parse(descriptor.id),
    stores, factory: sessionFactoryHarness(script.drivers(world)).factory,
    browserScreenshotCapture: { capture: async () => undefined }, clock, scheduler, acquireDeadlineMs: 60_000,
    duoCeremony: duoCeremonyGatesOver(database, clock, scheduler) });
  const common = { lifecycle: workerRunLifecyclePort(lifecycle), stores, authority: database, sessions: manager, emitter: deps.emitter,
    childRuns: createDurableChildRunExecutor({ authority: database,
      admission: { admitAndRelease: (context, plan) => lifecycle.admitDelegation(context, plan) },
      resolveTarget: (workflowId) => {
        const target = tree.find(member => member.id === workflowId);
        if (target === undefined) throw new Error(`the scripted ${descriptor.id} workflow delegates to no ${workflowId} child`);
        return target;
      } }),
    taskNotes: createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock }),
    clock, ids, scheduler, taskDeadlineMs: 60_000, log: recordingLogger().log };
  const writeSequencer = createWriteSequencer({ ...common, operator: "local-operator" });
  return { descriptor, tree, slot, stores, manager, common, writeSequencer };
}

function runExecution(context: RuntimeContext, script: ScriptedWorkflow, worker: ReturnType<typeof workerFor>) {
  const { deps, storage, active, heldNode, recorded } = context;
  const { database, lifecycle } = deps;
  const { ids } = storage;
  const { descriptor, tree, slot, stores, manager } = worker;
  const recordingPublishes = (run: RunRecord, script: ScriptedWorkflow, adapter: ReturnType<typeof createWorkbookLibraryAdapter>) => ({ ...adapter,
    invoke: (...args: Parameters<typeof adapter.invoke>) => {
      const nodeId = heldNode(run.envelope.runId);
      if (nodeId === script.writeNode && args[0].payload.schemaHash !== deriveSchemaHash(WorkbookReferenceReadRequestSchema, "output")) recorded.push({ runId: run.envelope.runId, nodeId, eid: "" });
      return adapter.invoke(...args);
    } });
  const resolveDescriptor = (workflowId: string) => scriptedDescriptorOf(workflowId);

  const inTree = (runId: string, rootId: string): boolean => {
    for (let id: string | undefined = runId; id !== undefined; id = database.authority.runs.get(id)?.envelope.parent?.runId) if (id === rootId) return true;
    return false;
  };
  const refuseOcr: ChatGptOcrAdapter = { capability: "ocr.extract", policy: { kind: "chatgpt-subscription-only", timeoutMs: 120_000 },
    invoke: () => { throw new Error("the scripted workflow reads no page with the OCR provider"); } };
  const claim = (rootId: string) => {
    const config = database.authority.runtimeConfig.get();
    if (config === undefined) throw new Error("the seeded authority holds no runtime config");
    const claimed = requireLifecycleApplied(lifecycle.claimNext({ commandId: ids.uuid(), workflow: descriptor.id, workerId: slot.workerId,
      runtimeConfig: { generation: config.generation, settingsRevision: config.settingsRevision,
        settingsFingerprint: config.settingsFingerprint, configFingerprint: config.configFingerprint } },
      (candidate) => {
        if (!inTree(candidate.envelope.runId, rootId)) {
          throw new Error(`the scripted worker would claim ${candidate.envelope.runId}; ${rootId} is not the oldest queued ${descriptor.id} run`);
        }
      }));
    const target = tree.find(member => member.id === claimed.envelope.workflow);
    if (target === undefined) throw new Error(`the scripted ${descriptor.id} workflow claimed a ${claimed.envelope.workflow} run it has no descriptor for`);
    active().execId = claimed.envelope.runId;
    manager.configureExecution(target.id, stores);
    return { claimed, target };
  };
  return { claim, recordingPublishes, resolveDescriptor, refuseOcr };
}

function executionFor(context: RuntimeContext, script: ScriptedWorkflow, worker: ReturnType<typeof workerFor>) {
  const { deps, storage } = context;
  const { database, clock, lifecycle } = deps;
  const { admission, runWorkbooks, artifacts, artifactProjector } = storage;
  const { slot, manager, common, writeSequencer } = worker;
  const { claim, recordingPublishes, resolveDescriptor, refuseOcr } = runExecution(context, script, worker);
  return (rootId: string): Promise<Readonly<{ run: RunRecord; outcome: ScriptedOutcome }>> => {
    const { claimed, target } = claim(rootId);
    const providers = { configSnapshots: database.authority.configSnapshots, idFactory: { next: randomUUID },
      adapters: { "ocr.extract": refuseOcr,
        "ocr.review": createOcrReviewAdapter({ clock, reader: createApprovedOcrRecordReader({ database, run: claimed, reader: lifecycle,
          resolveDescriptor, assertCurrent: () => admission.assertProfileRuntime() }) }),
        "ocr.approved-snapshot": createOcrApprovedSnapshotAdapter({ clock, reader: createApprovedOcrRecordReader({ database, run: claimed, reader: lifecycle,
          resolveDescriptor, assertCurrent: () => admission.assertProfileRuntime() }) }),
        "workbooks.library": recordingPublishes(claimed, script, createWorkbookLibraryAdapter({ repository: database.authority.workbooks, runId: claimed.envelope.runId, clock,
          publicationSource: () => ({ workflowId: target.id, workflowLabel: target.label, partitionDay: searchPartitionDay(new Date(claimed.envelope.enqueuedAt)) }),
          references: { runId: claimed.envelope.runId, write: command => { if (target.id !== "onboarding") throw new Error("the scripted workflow writes no reference"); return runWorkbooks.write(claimed, command); }, read: command => runWorkbooks.read(claimed, command),
            readFields: command => runWorkbooks.readReferenceFields(claimed, command) } })) } };
    deps.reportWorker(slot.workerId, WorkerActivitySchema.parse({ state: "busy", runId: claimed.envelope.runId }));
    return withBoundRunConfigFingerprint(manager, claimed.envelope.configFingerprint, () => executeClaimedRun(
      { ...common, descriptor: target, writeSequencer, providers, artifacts, artifactProjector,
        publishCheckpoint: createOcrCheckpointPublication(lifecycle, claimed, resolveDescriptor) },
      { run: claimed, claim: { workerId: WorkerIdSchema.parse(slot.workerId), claimGeneration: claimed.claimGeneration }, signal: new AbortController().signal },
    ), { browserMode: claimed.envelope.browserMode, screenshotContext: { runId: claimed.envelope.runId, descriptorFingerprint: claimed.envelope.contractFingerprint } })
      .then(outcome => ({ run: claimed, outcome }))
      .finally(() => { deps.reportWorker(slot.workerId, WorkerActivitySchema.parse({ state: "idle" })); });
  };
}

function blocksPeopleCheck(database: AuthorityDatabase, rootId: string, childId: string) {
  const { dependencies } = database.authority;
  const readiness = dependencies.readiness(rootId, "join");
  if (readiness.state !== "blocked" || readiness.reason !== "child-failed" || readiness.childRunId !== childId) return false;
  return dependencies.groups(rootId).some(({ manifest, group }) =>
    group.invocation.nodeId === "check-people" && manifest.parentRunId === rootId && manifest.edgeId === "i9-people"
    && manifest.join === "all" && manifest.policy.onChildFailed === "block-parent"
    && group.children.some(({ child, dependency }) => child.envelope.runId === childId && dependency.state === "failed")
    && group.children.every(({ dependency }) => dependency.state !== "active"));
}

function continuesTree(rootId: string, root: RunRecord | undefined, run: RunRecord, outcome: ScriptedOutcome) {
  if (root?.lifecycle.state === "terminal") return false;
  if (outcome.state === "done" || outcome.state === "yielded-delegation") return true;
  return outcome.state === "failed" && run.envelope.runId !== rootId && root?.lifecycle.state === "queued";
}

export async function startRuntime(context: RuntimeContext, script: ScriptedWorkflow): Promise<Runtime> {
  const { database } = context.deps;
  const worker = workerFor(context, script);
  const { manager } = worker;
  const executeOne = executionFor(context, script, worker);
  return { close: () => manager.closeAll("worker-stop"), execute: async (rootId: string): Promise<ScriptedOutcome> => {
    await nextTurn();
    let executed = await executeOne(rootId);
    for (;;) {
      const root = database.authority.runs.get(rootId);
      if (!continuesTree(rootId, root, executed.run, executed.outcome)) return executed.outcome;
      if (script === I9_CHECK_START_SCRIPT && executed.outcome.state === "failed"
        && executed.run.envelope.parent?.runId === rootId && executed.outcome.runId === executed.run.envelope.runId
        && blocksPeopleCheck(database, rootId, executed.outcome.runId)) return executed.outcome;
      await manager.closeAll("parked");
      await nextTurn();
      executed = await executeOne(rootId);
    }
  } };
}
