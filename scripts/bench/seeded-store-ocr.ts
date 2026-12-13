import assert from "node:assert/strict";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { READABLE_WORKFLOW_MODULES } from "../../src/backend/app/registries/workflow-registry.js";
import type { ProfileRuntimeStorage } from "../../src/backend/profiles/profile-runtime.js";
import { createCommandKernel } from "../../src/backend/runs/commands/command-kernel.js";
import { runQueuedSpanEvent } from "../../src/backend/runs/commands/run-queued-span.js";
import { createStartPlanService } from "../../src/backend/runs/commands/start-plan-service.js";
import { createOcrCheckpointPublication } from "../../src/backend/runs/lifecycle/ocr-checkpoint-publication.js";
import { readOcrReviewAuthority } from "../../src/backend/runs/lifecycle/ocr-review-authority.js";
import { RunRecordService, requireLifecycleApplied, workerRunLifecyclePort } from "../../src/backend/runs/lifecycle/run-record-service.js";
import { createDurableChildRunExecutor } from "../../src/backend/runtime/execution/durable-child-executor.js";
import { executeClaimedRun } from "../../src/backend/runtime/execution/run-executor.js";
import { createTimeoutDeadlineScheduler } from "../../src/backend/runtime/scheduling/timeout-deadline-scheduler.js";
import { WorkerSessionManager, withBoundRunConfigFingerprint } from "../../src/backend/runtime/workers/worker-sessions.js";
import { logAppendError } from "../../src/backend/storage/events/log-mutations.js";
import { createTimelineEmitter } from "../../src/backend/storage/events/timeline-emitter.js";
import { openLogDatabases } from "../../src/backend/storage/sqlite/profile-local-databases.js";
import type { AuthorityDatabase } from "../../src/backend/storage/sqlite/authority-database.js";
import { createWorkbookLibraryService } from "../../src/backend/workbooks/workbook-library-service.js";
import { workerPoolVersion } from "../../src/models/run/worker-pool.js";
import { OCR_ROSTER_FIELDS, OCR_ROSTER_TYPE_ID } from "../../src/models/workflows/ocr/roster.js";
import { ActorIdSchema, LOCAL_OPERATOR_ACTOR_ID as requestedBy, WorkerIdSchema } from "../../src/rules/identity/ids.js";
import { systemClock as clock } from "../../src/rules/time/clock.js";
import { seededOcrInput } from "./seeded-store-ocr-input.js";

const ids = { uuid: randomUUID };
const now = () => clock.now().toISOString();
const refuse = (): never => { throw new Error("checkpoint-ocr-unexpected-effect"); };
const resolve = (id: string) => READABLE_WORKFLOW_MODULES.find(module => module.descriptor.id === id)?.descriptor;
type Input = Awaited<ReturnType<typeof seededOcrInput>>;

function roster(database: AuthorityDatabase) {
  const workbooks = createWorkbookLibraryService({ repository: database.authority.workbooks, clock, sync: { withDownload: refuse } });
  const fields = [...OCR_ROSTER_FIELDS];
  const { libraryId } = workbooks.create({ name: "Checkpoint roster", themes: [], hasFormulas: false, sheets: [{
    id: "people", name: "People", width: 2, hidden: [], headerRow: 1,
    columnBindings: fields.map((fieldId, index) => ({ id: `field-${String(index)}`, sourceColumn: index, sourceHeader: index === 0 ? "EID" : "Name", fieldId, basis: "manual" as const })),
    rows: [{ id: "header", cells: [{ value: "EID" }, { value: "Name" }] }],
  }] });
  workbooks.putType({ id: OCR_ROSTER_TYPE_ID, name: "OCR roster", keyFieldId: "eid", fields, defaultWorkbookId: null });
  workbooks.operatorOperation(libraryId, "set-roster-type", { kind: "metadata", expectedVersion: 1, metadata: { typeId: OCR_ROSTER_TYPE_ID, sharePoint: null } });
  return { workbooks, workbookReferences: [{ entry: 1, libraryId, sheetId: "people", expectedVersion: workbooks.read(libraryId).version }] };
}

function start(database: AuthorityDatabase, lifecycle: RunRecordService, submission: Input["submission"]) {
  const descriptor = resolve("ocr"), config = database.authority.runtimeConfig.get();
  assert.ok(descriptor && config);
  const { workbooks, workbookReferences } = roster(database);
  const common = { authority: database, descriptors: { resolve }, clock, ids };
  const configIdentity = { configFingerprint: config.configFingerprint, configSnapshotId: config.configSnapshotId };
  const planner = createStartPlanService({ ...common, ...configIdentity, authorityRead: database, workbooks, planTtlMs: 600_000, plannedBy: requestedBy });
  const plan = planner.plan({ workflowId: descriptor.id, submissions: [submission], dryRun: false, workbookReferences,
    selectedStepKeys: descriptor.timeline.map(step => step.key) });
  assert.equal(plan.planned.length, 1, JSON.stringify(plan.refused));
  const kernel = createCommandKernel({ ...common, lifecycle, configIdentity, appVersion: "0.1.0",
    intakeParser: { parse: refuse }, intakeProjections: { resolve: refuse }, writeResolution: { recheck: refuse, resolveAbsent: refuse },
    workerRuntime: { pool: { admit: refuse, assertMember: refuse, start: refuse, ensure: refuse, stop: refuse,
      remove: refuse, direct: refuse, browser: refuse, checkParkedWrite: refuse } } });
  const result = kernel.execute({ commandId: randomUUID(), family: "start", type: "start-run", source: "dashboard", requestedBy, requestedAt: now(),
    target: { workflowId: descriptor.id, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints });
  assert.ok(result.state === "applied", "checkpoint-ocr-start-refused");
  const target = result.affectedTargets.find(entry => entry.family === "run");
  assert.ok(target?.family === "run");
  return { rootId: target.runId, config, workflow: descriptor.id };
}

function admit(database: AuthorityDatabase, workflow: string) {
  return database.withAuthorityTransaction(({ workerPools, workerSlots }) => {
    const pool = workerPools.get(workflow);
    if (pool !== undefined) assert.equal(pool.desiredWorkers, 0);
    const plan = workerPools.plan({ workflow, expectedVersion: workerPoolVersion(pool), desiredWorkers: 1, requestedBy, now: now() });
    assert.equal(plan.state, "applied");
    return WorkerIdSchema.parse(workerSlots.allocate({ workflow, poolIndex: 1, now: now() }).workerId);
  });
}

function execution(database: AuthorityDatabase, input: Input, lifecycle: RunRecordService, emitter: ReturnType<typeof createTimelineEmitter>) {
  const scheduler = createTimeoutDeadlineScheduler(clock);
  const { rootId, config, workflow } = start(database, lifecycle, input.submission);
  const workerId = admit(database, workflow);
  const sessions = new WorkerSessionManager({ workerId, workflowId: workflow, stores: input.stores, clock, scheduler,
    factory: { open: refuse, probeProfile: refuse }, duoCeremony: { openGate: refuse }, acquireDeadlineMs: 60_000 });
  const childRuns = createDurableChildRunExecutor({ authority: database,
    admission: { admitAndRelease: (context, plan) => lifecycle.admitDelegation(context, plan) },
    resolveTarget: id => { const descriptor = resolve(id); assert.ok(descriptor); return descriptor; } });
  const { generation, settingsRevision, settingsFingerprint, configFingerprint } = config;
  return { rootId, workerId, sessions, workflow, runtimeConfig: { generation, settingsRevision, settingsFingerprint, configFingerprint },
    deps: { authority: database, lifecycle: workerRunLifecyclePort(lifecycle), sessions, childRuns, clock, ids, scheduler, emitter,
      stores: input.stores, artifacts: input.artifacts, taskDeadlineMs: 60_000,
      log: { debug: () => undefined, info: () => undefined, warn: () => undefined } } };
}

async function runStep(runtime: ReturnType<typeof execution>, lifecycle: RunRecordService) {
  const { workerId, workflow, runtimeConfig, sessions, deps, rootId } = runtime;
  const run = requireLifecycleApplied(lifecycle.claimNext({ commandId: randomUUID(), workerId, workflow, runtimeConfig }, candidate => {
    assert.ok(candidate.envelope.runId === rootId || candidate.envelope.parent?.runId === rootId && candidate.envelope.workflow === "ocr-page");
  }));
  const descriptor = resolve(run.envelope.workflow);
  assert.ok(descriptor);
  sessions.configureExecution(descriptor.id, deps.stores);
  const outcome = await withBoundRunConfigFingerprint(sessions, run.envelope.configFingerprint, () => executeClaimedRun({
    ...deps, descriptor, publishCheckpoint: createOcrCheckpointPublication(lifecycle, run, resolve),
  }, { run, claim: { workerId, claimGeneration: run.claimGeneration }, signal: new AbortController().signal }),
  { browserMode: run.envelope.browserMode, screenshotContext: { runId: run.envelope.runId, descriptorFingerprint: run.envelope.contractFingerprint } });
  if (outcome.state === "failed") {
    const failure = deps.authority.authority.failures.get(outcome.failureId);
    assert.ok(failure);
    throw new Error(`checkpoint-ocr-failed: ${run.envelope.workflow} ${failure.nodeId ?? "run"} ${failure.code}`);
  }
  if (outcome.state !== "done" && outcome.state !== "yielded-delegation") throw new Error(`checkpoint-ocr-${outcome.state}`);
}

async function executeReview(context: ReturnType<ProfileRuntimeStorage["selectedContext"]>) {
  const { database } = context;
  const emitter = createTimelineEmitter({ repository: database.authority.timelineEvents, clock });
  const lifecycle = new RunRecordService({ database, clock, ids, resolveDescriptor: resolve,
    publishQueued: (run, publication) => {
      assert.ok(publication);
      emitter.emit(runQueuedSpanEvent({ run, ...publication, actorId: ActorIdSchema.parse(publication.actorId) }));
    } });
  const input = await seededOcrInput(context, lifecycle);
  const runtime = execution(database, input, lifecycle, emitter);
  const { rootId, sessions, workerId } = runtime;
  try {
    while (database.authority.runs.get(rootId)?.lifecycle.state !== "terminal") {
      await runStep(runtime, lifecycle);
      await sessions.closeAll("parked");
    }
    const result = database.authority.runs.get(rootId)?.lifecycle;
    assert.ok(result?.state === "terminal" && result.outcome === "done");
    const review = readOcrReviewAuthority(database.authority, lifecycle, rootId);
    assert.ok(review?.revision.records.length === 1, "checkpoint-ocr-record-missing");
    const [page] = review.revision.seed.review.accounting.outcomes;
    assert.ok(page?.state === "done", "checkpoint-ocr-page-missing");
  } finally {
    await sessions.closeAll("worker-stop");
    database.authority.workerPools.retireMember({ workerId, requestedBy, now: now() });
  }
}

export async function seedOcrReview(context: ReturnType<ProfileRuntimeStorage["selectedContext"]>) {
  const root = context.admission.stateRoot;
  const logs = openLogDatabases(join(root, "state.db"), root);
  try {
    logs.reconcile(true);
    const unbind = context.database.bindLogPublisher(mutation => {
      const [result] = logs.apply([mutation]).results;
      if (mutation.kind !== "append") return;
      assert.ok(result, "checkpoint-ocr-log-receipt-missing");
      const error = logAppendError(result);
      if (error !== undefined) throw error;
    });
    try { await executeReview(context); } finally { unbind(); }
  } finally { logs.close(); }
}
