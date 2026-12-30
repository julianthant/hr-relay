import { ExecutorSessionManager } from "../executor-sessions.js";
import { unusedWorkerPool } from "./unused-worker-pool.js";
import type { z } from "zod";
import type { StartPlannerDeps } from "../../../../src/backend/runs/start/plan.js";
import type { WorkbookActiveSelectionSchema } from "../../../../src/models/dashboard/workbook-library.js";
import { boundProfileAdmission } from "../synthetic-database-admission.js";
import { withBoundRunConfigFingerprint } from "../../../../src/backend/runtime/workers/worker-sessions.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { createCommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import type { WorkerPoolRuntimeAdoption } from "../../../../src/backend/runs/commands/worker-pool-commands.js";
import { createReceiptService } from "../../../../src/backend/runs/trust/receipt-service.js";
import { createStartPlanService } from "../../../../src/backend/runs/commands/start-plan-service.js";
import { createRunWorkbookService } from "../../../../src/backend/runs/workbooks.js";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { RunRecordService, runContinuationPort, workerRunLifecyclePort } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createDurableChildRunExecutor } from "../../../../src/backend/runtime/execution/durable-child-executor.js";
import { executeClaimedRun } from "../../../../src/backend/runtime/execution/run-executor.js";
import type { RunExecutorDependencies } from "../../../../src/backend/runtime/execution/run-execution-contract.js";
import type { ProtectedSecretSource } from "../../../../src/models/config/secrets.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import type { ProtectedInputBinding } from "../../../../src/models/write-safety/protected-input.js";
import { ActorIdSchema, FingerprintSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { bindWorkflowDelegationTargets, descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { UNSTORED_CONFIG_IDENTITY } from "../../fixtures/intake-kernel-seams.js";
import { singleAppliedRunId } from "../../fixtures/operator-command-fixtures.js";
import { createWriteResolutionExecutor } from "../../../../src/backend/runtime/writes/write-recovery.js";
import { testAdmittedWorker, testWorkerLifetime, testRunContinuation } from "../../fixtures/run-lifecycle-fixtures.js";

interface ChildOptions {
  resolve: (workflowId: string) => AnyWorkflowDescriptor | undefined,
  checkpointPublication?: (reader: Pick<RunRecordService, "read">, run: RunRecord, resolve: ChildOptions["resolve"]) => NonNullable<RunExecutorDependencies["publishCheckpoint"]>,
  options?: Readonly<{ poolIndex?: number; workbooks?: StartPlannerDeps["workbooks"]; protectedSecrets?: ProtectedSecretSource;
    ocrProviderAvailable?: () => boolean;
    verifyOcrRerunPdf?: Parameters<typeof createStartPlanService>[0]["verifyOcrRerunPdf"];
    diagnostics?: Parameters<typeof createDurableChildRunExecutor>[0]["diagnostics"];
    resolveParkedWrites?: boolean;
    resolutionDescriptor?: AnyWorkflowDescriptor;
    workerRuntime?: (lifecycle: RunRecordService) => WorkerPoolRuntimeAdoption;
    resources?(reader: Pick<RunRecordService, "read">, run: RunRecord): Pick<RunExecutorDependencies, "providers" | "artifactProjector" | "taskNotes"> }>;
}

function ocrOptions(options: ChildOptions["options"]) {
  return {
    ...(options?.verifyOcrRerunPdf === undefined ? {} : { verifyOcrRerunPdf: options.verifyOcrRerunPdf }),
    ...(options?.ocrProviderAvailable === undefined ? {} : { ocrProviderAvailable: options.ocrProviderAvailable }),
  };
}

function childServices(deps: RunExecutorDependencies, database: AuthorityDatabase, { resolve, options }: ChildOptions) {
  const { clock } = deps;
  const emitter = createTimelineEmitter({ repository: database.authority.timelineEvents, clock });
  const lifecycle = new RunRecordService({ database, clock, ids: deps.ids, resolveDescriptor: resolve,
    ...(deps.inquiryReceipt === undefined ? {} : { inquiryReceipt: deps.inquiryReceipt }),
    publishQueued: (run, publication) => {
      assert.ok(publication);
      emitter.emit(runQueuedSpanEvent({ run, ...publication, actorId: ActorIdSchema.parse(publication.actorId) }));
    } });
  const unused = (): never => { throw new Error("unrequested canonical fixture effect"); };
  const workbookRows = createRunWorkbookService({ database, clock, resolveDescriptor: resolve });
  const kernel = createCommandKernel({ ...(deps.inquiryReceipt === undefined ? {} : { inquiryReceipt: deps.inquiryReceipt }),
    authority: database, lifecycle, clock, ids: { uuid: randomUUID }, appVersion: "0.1.0",
    workbookRows,
    ...ocrOptions(options),
    ensureReceipt: runId => {
      const run = database.authority.runs.get(runId); assert.ok(run);
      const descriptor = resolve(run.envelope.workflow); assert.ok(descriptor);
      return createReceiptService({ database, runReader: lifecycle, descriptors: [descriptor] }).ensureReceipt(runId);
    },
    descriptors: { resolve }, configIdentity: UNSTORED_CONFIG_IDENTITY,
    writeResolution: options?.resolveParkedWrites === true
      ? createWriteResolutionExecutor({ continuation: runContinuationPort(lifecycle),
        descriptors: { resolve: id => options.resolutionDescriptor?.id === id ? options.resolutionDescriptor : resolve(id) }, ids: deps.ids })
      : createWriteResolutionExecutor({ continuation: testRunContinuation(database, clock), descriptors: { resolve }, ids: deps.ids }),
    workerRuntime: options?.workerRuntime?.(lifecycle) ?? { pool: unusedWorkerPool(unused) } });
  const childRuns = createDurableChildRunExecutor({ authority: database,
    admission: { admitAndRelease: (context, plan) => lifecycle.admitDelegation(context, plan) },
    ...(options?.diagnostics === undefined ? {} : { diagnostics: options.diagnostics }),
    resolveTarget: id => { const target = resolve(id); assert.ok(target); return target; } });
  return { lifecycle, kernel, childRuns };
}

function workerBinding(deps: RunExecutorDependencies, database: AuthorityDatabase, path: string, { resolve, options }: ChildOptions) {
  const { clock } = deps;
  const poolIndex = options?.poolIndex ?? 1;
  let initialBinding = true;
  let home: Readonly<{ workerId: string; workflow: string; ordinal: number; createdAt: string; path: string }> | undefined;
  return (root: RunRecord) => {
    if (initialBinding) {
      if (!(deps.sessions instanceof ExecutorSessionManager) || deps.sessions.hasRunBinding) {
        deps.sessions.releaseRunConfigFingerprint();
      }
      initialBinding = false;
    }
    const descriptor = resolve(root.envelope.workflow);
    assert.ok(descriptor);
    if (home === undefined) {
      const admitted = testAdmittedWorker(database, clock, { path, workflow: descriptor.id, poolIndex,
        browserSystems: deps.stores.stores.flatMap(store => store.kind === "browser" ? [store.namespace] : []) });
      home = { workerId: admitted.workerId, workflow: admitted.member.workflow, ordinal: admitted.member.ordinal,
        createdAt: admitted.member.createdAt, path: realpathSync(path) };
    }
    const runtime = database.authority.runtimeConfig.get();
    assert.ok(runtime);
    const owner = testWorkerLifetime(database, descriptor.id, poolIndex);
    assert.equal(owner.workerId, home.workerId);
    assert.equal(owner.member.workflow, home.workflow);
    assert.equal(owner.member.ordinal, home.ordinal);
    assert.equal(owner.member.createdAt, home.createdAt);
    assert.equal(owner.member.poolIndex, poolIndex);
    assert.equal(owner.member.retiredAt, null);
    assert.equal(realpathSync(path), home.path);
    assert.equal(database.backup.getSourceDatabaseIdentity(), AuthorityDatabase.stopped.sourceDatabaseIdentity(boundProfileAdmission(home.path).upgrade.authorityBackupExpectedSource()));
    return { descriptor, owner, runtime };
  };
}

function childStep(deps: RunExecutorDependencies, { lifecycle, childRuns }: ReturnType<typeof childServices>,
  prepare: ReturnType<typeof workerBinding>, { resolve, checkpointPublication, options }: ChildOptions) {
  return async function step(root: RunRecord, signal: AbortSignal) {
    let stage: "prepare" | "claim" | "execute" = "prepare";
    try {
      signal.throwIfAborted();
      await deps.sessions.closeAll("parked");
      const { descriptor, owner, runtime } = prepare(root);
      stage = "claim";
      const next = lifecycle.claimNext({ commandId: randomUUID(), workflow: descriptor.id, workerId: owner.workerId,
        runtimeConfig: { generation: runtime.generation,
          settingsRevision: runtime.settingsRevision, settingsFingerprint: runtime.settingsFingerprint,
          configFingerprint: runtime.configFingerprint } });
      assert.ok(next.state === "applied" || next.state === "applied-already", JSON.stringify(next));
      assert.ok("run" in next);
      const run = next.run, execution = resolve(run.envelope.workflow);
      assert.ok(execution);
      deps.sessions.configureExecution(execution.id, deps.stores);
      const claim = { workerId: owner.workerId, claimGeneration: run.claimGeneration };
      stage = "execute";
      const outcome = await withBoundRunConfigFingerprint(deps.sessions, FingerprintSchema.parse(run.envelope.configFingerprint),
        () => executeClaimedRun({ ...deps, lifecycle: workerRunLifecyclePort(lifecycle), descriptor: execution, childRuns,
          ...options?.resources?.(lifecycle, run),
          ...(checkpointPublication === undefined ? {} : { publishCheckpoint: checkpointPublication(lifecycle, run, resolve) }) },
          { run, claim, signal }), { browserMode: run.envelope.browserMode, screenshotContext: { runId: run.envelope.runId,
          descriptorFingerprint: run.envelope.contractFingerprint,
          ...(run.envelope.captureBrowserScreenshots === undefined ? {} : { captureBrowserScreenshots: run.envelope.captureBrowserScreenshots }) } });
      if (deps.sessions instanceof ExecutorSessionManager) assert.equal(deps.sessions.hasRunBinding, false);
      return { run, claim, outcome };
    } catch (error) {
      const kind = error instanceof Error ? "ERROR" : error === null ? "NULL" : error === undefined ? "UNDEFINED" : "OTHER";
      throw new AggregateError([error, new Error(JSON.stringify({ stage, kind }))], `canonical child fixture failed during ${stage}`, { cause: error });
    }
  };
}

function bindStartGraph(root: AnyWorkflowDescriptor, resolve: ChildOptions["resolve"]): void {
  const descriptors = new Map([[root.id, root]]);
  for (const descriptor of descriptors.values()) {
    for (const node of descriptorRuntimeNodes(descriptor)) {
      if (node.kind !== "child-run" || descriptors.has(node.target.id)) continue;
      const child = resolve(node.target.id);
      assert.ok(child && child.id === node.target.id, "canonical fixture delegation target unavailable");
      descriptors.set(child.id, child);
    }
  }
  bindWorkflowDelegationTargets([...descriptors.values()]);
}

function childPlans(database: AuthorityDatabase, { clock, inquiryReceipt }: RunExecutorDependencies, kernel: ReturnType<typeof childServices>["kernel"], { resolve, options }: ChildOptions) {
  const receipt = inquiryReceipt === undefined ? {} : { inquiryReceipt };
  const plans: ReturnType<ReturnType<typeof createStartPlanService>["plan"]>[] = [];
  return {
    plans,
    start(descriptor: AnyWorkflowDescriptor, input: unknown, startOptions: Readonly<{ dryRun: boolean; protectedSubmissionBindings?: readonly ProtectedInputBinding[];
      workbookReferences?: readonly z.infer<typeof WorkbookActiveSelectionSchema>[]; selectedStepKeys?: readonly string[];
      stepOmissions?: readonly Readonly<{ workflow?: string; step: string; facts: Readonly<Record<string, unknown>> }>[]; rerunSource?: unknown; warningAcknowledgment?: string }>) {
      assert.equal(resolve(descriptor.id), descriptor);
      bindStartGraph(descriptor, resolve);
      const active = database.authority.runtimeConfig.get();
      assert.ok(active);
      const planner = createStartPlanService({ ...receipt, authority: database, authorityRead: database, descriptors: { resolve },
        ...(options?.workbooks === undefined ? {} : { workbooks: options.workbooks }),
        ...(options?.protectedSecrets === undefined ? {} : { protectedSecrets: options.protectedSecrets }),
        ...ocrOptions(options),
        clock, ids: { uuid: randomUUID }, planTtlMs: 600_000, plannedBy: LOCAL_OPERATOR_ACTOR_ID,
        configFingerprint: active.configFingerprint, configSnapshotId: active.configSnapshotId,
        ...(startOptions.protectedSubmissionBindings === undefined ? {} : { protectedSubmissionBindings: startOptions.protectedSubmissionBindings }) });
      const plan = planner.plan({ workflowId: descriptor.id, submissions: input === undefined && startOptions.rerunSource !== undefined ? [] : [input], dryRun: startOptions.dryRun,
        ...(startOptions.workbookReferences === undefined ? {} : { workbookReferences: startOptions.workbookReferences }),
        ...(startOptions.stepOmissions === undefined ? {} : { stepOmissions: startOptions.stepOmissions }),
        ...(startOptions.rerunSource === undefined ? {} : { rerunSource: startOptions.rerunSource, warningAcknowledgment: startOptions.warningAcknowledgment }),
        selectedStepKeys: startOptions.selectedStepKeys ?? descriptor.timeline.map(step => step.key) });
      assert.equal(plan.planned.length, 1, JSON.stringify(plan.refused));
      assert.equal(plan.refused.length, 0);
      plans.push(plan);
      const result = kernel.execute({ commandId: randomUUID(), family: "start", type: "start-run", source: "dashboard",
        requestedBy: LOCAL_OPERATOR_ACTOR_ID, requestedAt: clock.now().toISOString(), target: { workflowId: descriptor.id,
          startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints });
      if (result.state === "rejected") assert.fail(result.code + " " + result.message);
      const run = database.authority.runs.get(singleAppliedRunId(result));
      assert.ok(run);
      return run;
    },
  };
}

function childExecution(deps: RunExecutorDependencies, database: AuthorityDatabase, input: ChildOptions,
  prepare: ReturnType<typeof workerBinding>) {
  const services = childServices(deps, database, input);
  const step = childStep(deps, services, prepare, input);
  return { ...services, step, ...childPlans(database, deps, services.kernel, input),
    async execute(root: RunRecord, signal: AbortSignal) {
      const outcomes: Awaited<ReturnType<typeof executeClaimedRun>>[] = [];
      for (;;) {
        const current = database.authority.runs.get(root.envelope.runId);
        assert.ok(current);
        if (current.lifecycle.state === "terminal") return { run: current, outcomes };
        const { outcome } = await step(root, signal);
        outcomes.push(outcome);
        if (outcome.state !== "done" && outcome.state !== "yielded-delegation") return { run: database.authority.runs.get(root.envelope.runId), outcomes };
      }
    },
  };
}

export function canonicalChildExecution(deps: RunExecutorDependencies, database: AuthorityDatabase, path: string,
  configuration: ChildOptions | ChildOptions["resolve"]) {
  const input = typeof configuration === "function" ? { resolve: configuration } : configuration;
  const prepare = workerBinding(deps, database, path, input);
  const freshExecutor = () => childExecution(deps, database, input, prepare);
  const freshWorker = () => childExecution(deps, database, input, workerBinding(deps, database, path, input));
  return { ...freshExecutor(), freshExecutor, freshWorker };
}
