import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { isStartPlanExpired, type StartPlanRecord } from "../../../models/run/start-plan.js";
import { SourceBoundRunSchema } from "../../../models/run/rerun.js";
import { startSupersedeTargets } from "../../../models/run/start-supersede.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { CommandAdmissionRequestSchema, type CommandRequest, CommandResultSchema } from "../../../rules/commands/commands.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { runtimeBuildIsCurrent } from "../../runtime/build-id.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import type { RunBasicCommand } from "./run-lifecycle-commands.js";
import { fanOutQueuedRuns, type TargetReference, type VersionChange } from "../lifecycle/run-fan-out.js";
import { assertOcrRecoverySnapshotCurrent } from "../lifecycle/ocr-review-authority.js";
import { RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import { reviewedRunSettingsCurrent } from "../settings/run-settings.js";
import { assertInquiryStart, workflowPreflightScope } from "../start/preflight-scope.js";
import { requiresOcrForStart, assertOcrStartReady } from "../start/ocr-readiness.js";
import { buildRerunPlan, RerunRefusedError } from "../start/rerun.js";
import { applied, type CommandApplication } from "./command-application.js";
import type { CommandKernelDependencies } from "./command-kernel.js";
import { CommandRefusal, conflict, reject } from "./command-refusal.js";
import { failedLaunchRetryScope, lifecycleRefusal, requireLaunchMode, refuseRunAfterPlan, requireRun, resolveDescriptorOrReject } from "./run-command-context.js";
import { PreflightAdmissionRefusal } from "../../../rules/preflight/preflight-admission.js";
import { selectedWorkbooks } from "./start-workbooks.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";

type StartRequest = Extract<CommandRequest, { family: "start" }>;

export interface RunConfigIdentity {
  readonly configFingerprint: string;
  readonly configSnapshotId: string;
}

export function refusePreflight(error: unknown): never {
  if (error instanceof PreflightAdmissionRefusal) throw error;
  throw new PreflightAdmissionRefusal("unavailable", "Preflight detectors could not verify readiness.", { cause: error });
}

export function parseRetry(input: unknown) {
  const request = CommandAdmissionRequestSchema.parse(input);
  if (request.family !== "run" || request.type !== "retry") throw new Error("retry-command-required");
  return request;
}

function retryReadiness(dependencies: CommandKernelDependencies, repositories: AuthorityRepositories, request: RunBasicCommand) {
  const scope = failedLaunchRetryScope(dependencies, repositories, request);
  if (scope === undefined) return undefined;
  if (dependencies.preflight === undefined) throw new PreflightAdmissionRefusal("unavailable", "Preflight detectors could not verify readiness.");
  return { scope, admission: dependencies.preflight };
}

export function assertRetryReady(dependencies: CommandKernelDependencies, repositories: AuthorityRepositories, request: RunBasicCommand): void {
  const readiness = retryReadiness(dependencies, repositories, request);
  readiness?.admission.assertReady(readiness.scope);
}

export function startPreparation(dependencies: CommandKernelDependencies, repositories: AuthorityRepositories, request: StartRequest | RunBasicCommand) {
  if (request.family === "run") return { scope: retryReadiness(dependencies, repositories, request)?.scope, needsOcr: false };
  const { descriptor, plan } = readStartPlan(dependencies, repositories, request, dependencies.clock.now().toISOString());
  return { scope: workflowPreflightScope(descriptor, plan), needsOcr: dependencies.prepareOcrProvider !== undefined
    && requiresOcrForStart(repositories, descriptor, plan) };
}

function requirePlan(dependencies: CommandKernelDependencies, repositories: AuthorityRepositories, request: StartRequest) {
  const descriptor = resolveDescriptorOrReject(dependencies, request, request.target.workflowId);
  if (descriptor.surfaces.inputRun?.assistantOnly === true) {
    const session = request.source === "assistant" ? repositories.assistantProposals.sessions.byCommand(request.commandId) : undefined;
    if (dependencies.assistantRevalidate === undefined || session?.outcome.state !== "claimed" || session.claim.dryRun
      || canonicalJsonStringify(session.claim.command) !== canonicalJsonStringify(request)) {
      reject(request, "policy-refused", "This workflow starts only through an authorized read-only Assistant session.");
    }
  }
  const plan = repositories.startPlans.get(request.target.startPlanId);
  if (plan === undefined) {
    reject(request, "target-not-found", `start plan ${request.target.startPlanId} does not exist; plan before starting`);
  }
  if (plan.workflowId !== request.target.workflowId) {
    reject(
      request,
      "invalid-state",
      `start plan ${plan.startPlanId} was planned for ${plan.workflowId}, not ${request.target.workflowId}`,
    );
  }
  if (descriptor.version !== plan.descriptorVersion
    || descriptor.contractFingerprint !== plan.descriptorFingerprint) {
    reject(
      request,
      "schema-mismatch",
      `start plan ${plan.startPlanId} was planned against ${plan.workflowId} v${String(plan.descriptorVersion)} `
      + `but the registered descriptor is v${String(descriptor.version)}; re-plan before starting`,
    );
  }
  const currentIngressHash = deriveSchemaHash(descriptor.input, "input");
  const currentCanonicalHash = deriveSchemaHash(descriptor.canonicalInput, "output");
  if (currentIngressHash !== plan.ingressSchemaHash || currentCanonicalHash !== plan.canonicalInputSchemaHash) {
    reject(
      request,
      "schema-mismatch",
      `start plan ${plan.startPlanId} was planned against a different ingress/canonical schema for ${plan.workflowId}; re-plan before starting`,
    );
  }
  return { plan, descriptor };
}

function confirmPlan(request: StartRequest, plan: StartPlanRecord, now: string) {
  const mismatched = [
    ["descriptor", plan.descriptorFingerprint, request.payload.descriptorFingerprint],
    ["config", plan.configFingerprint, request.payload.configFingerprint],
    ["ingress schema", plan.ingressSchemaHash, request.payload.ingressSchemaHash],
    ["canonical-input schema", plan.canonicalInputSchemaHash, request.payload.canonicalInputSchemaHash],
    ["input", plan.inputFingerprint, request.payload.inputFingerprint],
  ].find(([, planned, presented]) => planned !== presented);
  if (mismatched !== undefined) reject(request, "schema-mismatch",
    `start plan ${plan.startPlanId} was planned against a different ${String(mismatched[0])}; re-plan before starting`);
  const confirmationVersion = plan.consumedBy === undefined ? plan.version : plan.version - 1;
  if (request.target.expectedVersion !== confirmationVersion) conflict(request, plan.version,
    `start plan ${plan.startPlanId} confirmation expected revision ${String(confirmationVersion)} but received ${String(request.target.expectedVersion)}; re-plan before starting`);
  if (plan.consumedBy !== undefined) reject(request, "invalid-state",
    `start plan ${plan.startPlanId} was already consumed by command ${plan.consumedBy.commandId}`);
  if (isStartPlanExpired(plan, Date.parse(now))) reject(request, "RUN_START_PLAN_EXPIRED",
    `start plan ${plan.startPlanId} expired at ${plan.expiresAt}`);
}

function reviewRerun(dependencies: CommandKernelDependencies, repositories: AuthorityRepositories, request: StartRequest,
  { descriptor, plan }: { descriptor: AnyWorkflowDescriptor; plan: StartPlanRecord }) {
  if (plan.rerun !== undefined) {
    let current;
    try {
      current = buildRerunPlan(repositories, descriptor, plan.rerun.source, { planned: plan.planned, acknowledgment: plan.rerun.acknowledgment, stepOmissions: plan.stepOmissions,
        schemaReader: dependencies.authority.runLifecycle?.evidenceSchemaHash });
    } catch (error) {
      if (error instanceof RunContinuationRefusedError) reject(request, "RUN_CONTINUATION_REFUSED", ERROR_CATALOG.RUN_CONTINUATION_REFUSED.text);
      if (!(error instanceof RerunRefusedError)) throw error;
      reject(request, error.code === "source-stale" ? "replan-required" : error.code, error.message);
    }
    if (canonicalJsonStringify(current.continuation ?? null) !== canonicalJsonStringify(plan.rerun.continuation ?? null)) {
      reject(request, "replan-required", "Interrupted run evidence changed. Review the steps again.");
    }
    if (canonicalJsonStringify(current) !== canonicalJsonStringify(plan.rerun)
      || (current.warnings.length > 0 && current.acknowledgment !== current.warningDigest)) {
      throw new CommandRefusal(CommandResultSchema.parse({ state: "confirmation-required", commandId: request.commandId,
        warningDigest: current.warningDigest, message: "Confirm the current repeat warning before final submission" }));
    }
  }
}

function readStartPlan(
  dependencies: CommandKernelDependencies,
  repositories: AuthorityRepositories,
  request: Extract<CommandRequest, { family: "start" }>,
  now: string,
) {
  const { descriptor, plan } = requirePlan(dependencies, repositories, request);
  confirmPlan(request, plan, now);
  assertInquiryStart(descriptor, plan.dryRun, dependencies.inquiryReceipt);
  requireLaunchMode(request, descriptor, plan, dependencies.inquiryReceipt);
  if (!reviewedRunSettingsCurrent(repositories, plan)) {
    reject(request, "replan-required", "Settings changed after this plan was reviewed; review a fresh plan before starting");
  }
  reviewRerun(dependencies, repositories, request, { descriptor, plan });
  if (descriptor.enqueue === "supersede-active") {
    for (const entry of plan.planned) {
      const current = startSupersedeTargets(repositories.runs.listByItem({ workflow: plan.workflowId, itemId: entry.itemId }));
      if (entry.supersedeTargets === undefined || canonicalJsonStringify(entry.supersedeTargets) !== canonicalJsonStringify(current)) {
        reject(request, "replan-required", "Active runs changed after the supersede preview; review a fresh plan before starting");
      }
    }
  }
  if (plan.rerun?.continuation !== undefined) return { descriptor, plan, selectedSources: undefined };
  return { descriptor, plan, selectedSources: selectedWorkbooks(repositories, request, descriptor, plan) };
}

function startOptions(dependencies: CommandKernelDependencies, request: StartRequest, plan: StartPlanRecord) {
  const continuation = plan.rerun?.continuation;
  const { continuation: _continuation, ...binding } = plan.rerun ?? {};
  return {
    commandId: request.commandId, actorId: request.requestedBy,
    ...(plan.rerun === undefined ? {} : { sourceBound: SourceBoundRunSchema.parse({ ...binding, confirmationCommandId: request.commandId }) }),
    ...(continuation === undefined ? {} : { continuation }),
    workflow: plan.workflowId,
    descriptorVersion: plan.descriptorVersion,
    contractFingerprint: plan.descriptorFingerprint,
    ...(plan.requestedInstance === undefined ? {} : { requestedInstance: plan.requestedInstance }),
    resolvedInstance: plan.resolvedInstance,
    configFingerprint: plan.configFingerprint,
    configSnapshotId: plan.configSnapshotId,
    shape: plan.shape,
    priority: plan.priority,
    dryRun: plan.dryRun,
    ...(plan.recovery === undefined ? {} : { recovery: plan.recovery }),
    ...(plan.browserMode === undefined ? {} : { browserMode: plan.browserMode }),
    ...(plan.captureBrowserScreenshots === undefined
      ? {}
      : { captureBrowserScreenshots: plan.captureBrowserScreenshots }),
    ...(plan.stepOmissions === undefined ? {} : { stepOmissions: plan.stepOmissions }),
    ingressSchemaHash: plan.ingressSchemaHash,
    appVersion: dependencies.appVersion,

    session: {
      sessionId: dependencies.ids.uuid(),
      origin: { kind: "start-plan" as const, startPlanId: plan.startPlanId, actorId: request.requestedBy },
    },
  };
}

function consumePlan(repositories: AuthorityRepositories, request: StartRequest, now: string, plan: StartPlanRecord) {
  const consumption = repositories.startPlans.consume({
    startPlanId: request.target.startPlanId,
    expectedVersion: request.target.expectedVersion,
    commandId: request.commandId,
    descriptorFingerprint: request.payload.descriptorFingerprint,
    configFingerprint: request.payload.configFingerprint,
    ingressSchemaHash: request.payload.ingressSchemaHash,
    canonicalInputSchemaHash: request.payload.canonicalInputSchemaHash,
    inputFingerprint: request.payload.inputFingerprint,
    now,
  });
  if (consumption.state === "refused") {
    if (consumption.code === "version-mismatch") conflict(request, plan.version, consumption.message);
    if (consumption.code === "fingerprint-mismatch") reject(request, "schema-mismatch", consumption.message);
    reject(request, consumption.code === "expired" ? "RUN_START_PLAN_EXPIRED" : "invalid-state", consumption.message);
  }
  if (consumption.state !== "consumed") {
    throw new Error(
      `start plan ${plan.startPlanId} reported ${consumption.state} for a first execution of command ${request.commandId}; `
      + "an unjournaled command cannot have consumed a plan",
    );
  }

  const startReference: TargetReference = {
    family: "start",
    workflowId: request.target.workflowId,
    startPlanId: request.target.startPlanId,
    expectedVersion: request.target.expectedVersion,
  };
  const affectedTargets: TargetReference[] = [startReference];
  const versionChanges: VersionChange[] = [{
    target: startReference,
    before: request.target.expectedVersion,
    after: consumption.plan.version,
  }];
  return { affectedTargets, versionChanges };
}

function verifyContinuation(dependencies: CommandKernelDependencies, repositories: AuthorityRepositories,
  request: StartRequest, plan: StartPlanRecord) {
  if (plan.rerun?.continuation === undefined) return;
  const source = requireRun(repositories, request, plan.rerun.source.runId);
  try {
    assertOcrRecoverySnapshotCurrent(repositories, dependencies.lifecycle, source, workflow => dependencies.descriptors.resolve(workflow));
  } catch (error) {
    if (!(error instanceof RunContinuationRefusedError)) throw error;
    reject(request, "RUN_CONTINUATION_REFUSED", ERROR_CATALOG.RUN_CONTINUATION_REFUSED.text);
  }
}

export function executeStartRun(
  dependencies: CommandKernelDependencies,
  repositories: AuthorityRepositories,
  request: Extract<CommandRequest, { family: "start" }>,
  now: string,
): CommandApplication {
  const { descriptor, plan, selectedSources } = readStartPlan(dependencies, repositories, request, now);
  if (!runtimeBuildIsCurrent()) {
    reject(request, "RUN_START_RESTART_REQUIRED", ERROR_CATALOG.RUN_START_RESTART_REQUIRED.text);
  }
  dependencies.preflight?.assertReady(workflowPreflightScope(descriptor, plan));
  assertOcrStartReady(repositories, descriptor, plan, dependencies.ocrProviderAvailable);
  if (descriptor.enqueue === "reject-active") refuseRunAfterPlan(repositories, request, plan);
  verifyContinuation(dependencies, repositories, request, plan);
  const { affectedTargets, versionChanges } = consumePlan(repositories, request, now, plan);
  const fanOut = fanOutQueuedRuns(
    repositories,
    dependencies.lifecycle,
    (message, refusal, activeEntry) => {
      if (refusal !== undefined) return lifecycleRefusal(request, refusal);
      throw new CommandRefusal({ state: "rejected", commandId: request.commandId, code: "policy-refused", message, activeEntry });
    },
    {
      descriptor,
      envelope: startOptions(dependencies, request, plan),
      planned: plan.planned.map((planned) => ({
        itemId: planned.itemId,
        title: planned.title, subtitle: planned.subtitle,
        ...(plan.rerun === undefined || repositories.runs.get(plan.rerun.source.runId)?.envelope.itemId !== planned.itemId
          ? {} : { retryOf: plan.rerun.source.runId }),
        matchKey: planned.matchKey,
        rawInput: planned.rawInput,
        parsedInput: planned.input,
        ...(planned.workbookReferences === undefined ? {} : { workbookReferences: planned.workbookReferences }),
      })),
      now,
      origin: `plan ${plan.startPlanId}`,
    },
  );

  if (fanOut.runs.length > 0 && selectedSources !== undefined && selectedSources.length > 0) {
    repositories.workbooks.rememberLastUsed({
      workflowId: plan.workflowId, acceptedCommandId: request.commandId, usedAt: now, sources: selectedSources,
    });
  }

  return applied(
    request,
    [...affectedTargets, ...fanOut.affectedTargets],
    [...versionChanges, ...fanOut.versionChanges],
  );
}
