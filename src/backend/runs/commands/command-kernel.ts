import type { WorkflowSourcePolicy } from "../../../models/config/dashboard-workflow-sources.js";
import type { AssistantActionManifestSchema } from "../../../models/profiles/assistant-permissions.js";
import type { EvidenceSchemaReader } from "../../../models/storage/evidence-schema-admission.js";
import type { SchemaBoundCanonicalValue } from "../../../models/validation/schema-bound-value.js";
import { type AssistantModelPreferenceCommandRequestSchema, type commandAssistantAvailability, CommandAdmissionRequestSchema, CommandIdentityConflictError, type CommandRequest, type CommandResult, CommandResultSchema, StartCommandRequestSchema } from "../../../rules/commands/commands.js";
import type { IdFactory } from "../../../rules/identity/identifiers.js";
import type { PreflightAdmission } from "../../../rules/preflight/preflight-admission.js";
import type { Clock } from "../../../rules/time/clock.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { withCanonicalRunCommandScope } from "../../storage/sqlite/command-record-row.js";
import type { executeFailureResolution } from "../lifecycle/failure-resolution.js";
import { reviseOcrReview } from "../lifecycle/ocr-review-authority.js";
import { runTarget, type TargetReference } from "../lifecycle/run-fan-out.js";
import { lifecycleCommandId, type RunRecordService } from "../lifecycle/run-record-service.js";
import type { NotificationInbox } from "../notifications/inbox.js";
import { applied, applyAdministrative, rollbackSettings, failedStart, unexpectedStartFailure, bulkChildFailure,
  commandRefusal, commandTime, type CommandApplication } from "./command-application.js";
import { CommandRefusal, conflict, reject } from "./command-refusal.js";
import { isAdmittedUnsettled, replay } from "./command-replay.js";
import { executeResolveGate } from "./gate-command.js";
import { executeNotification, notificationCommandReceipt } from "./notification-commands.js";
import { pauseApplication, lifecycleRun, editableReview, reviewRefusalText, requireRun, requireStoredRunContract, requireStoredRunWorkflow, type WorkflowDescriptorResolver } from "./run-command-context.js";
import { executeBump, executeCancel, executeDelete, executePauseResume, executeRetry, type RunBasicCommand } from "./run-lifecycle-commands.js";
import { executePresentation } from "./run-rename-command.js";
import { executeSettings, executeSettingsCommand, type SettingsApplicationExecutor, type SettingsCommitted } from "./settings-command.js";
import { executeStartRun, parseRetry, startPreparation, refusePreflight, type RunConfigIdentity } from "./start-command.js";
import { executeWorkerPoolCommand, type WorkerPoolRuntimeAdoption, workerPoolSerializationKey } from "./worker-pool-commands.js";
import { executeWriteResolution, validateRecheckNumber, type WriteResolutionExecutor } from "./write-resolution-command.js";
import type { z } from "zod";
import { createSerialization, type Serialize } from "./command-serialization.js";
import { assistantManifest, availability, executePreference } from "./command-assistant.js";

export interface CommandAuthority {
  readonly runLifecycle?: Readonly<{ evidenceSchemaHash: EvidenceSchemaReader }>;
  withAuthorityTransaction<Result>(work: (repositories: AuthorityRepositories) => Result): Result;
  afterAuthorityCommit?(publish: () => void): void;
}

export interface CommandKernelDependencies {
  readonly inquiryReceipt?: import("../../systems/servicenow/driver-declaration.js").InquiryReceiptReader;
  readonly ensureReceipt?: (runId: string) => unknown;
  readonly workbookRows?: Readonly<{
    resolve(repositories: AuthorityRepositories, command: Extract<CommandRequest, { type: "resolve-workbook-row" }>): unknown;
    resolveReference?(repositories: AuthorityRepositories, command: Extract<CommandRequest, { type: "resolve-workbook-reference-row" }>, capturedAt: string): SchemaBoundCanonicalValue | Readonly<{ state: "pending" }>;
  }>;
  readonly preflight?: PreflightAdmission;
  readonly ocrProviderAvailable?: () => boolean;
  readonly prepareOcrProvider?: (signal: AbortSignal) => Promise<void>;
  readonly applicationQuitAvailable?: boolean;
  readonly authority: CommandAuthority;
  readonly lifecycle: RunRecordService;
  readonly clock: Clock;
  readonly ids: IdFactory;

  readonly appVersion: string;
  readonly descriptors: WorkflowDescriptorResolver;
  readonly readableDescriptors?: WorkflowDescriptorResolver;
  readonly writeResolution: WriteResolutionExecutor;
  readonly workerRuntime: WorkerPoolRuntimeAdoption;
  readonly configIdentity: RunConfigIdentity;
  readonly settings?: SettingsApplicationExecutor;
  readonly settingsCommitted?: SettingsCommitted;
  readonly authorityProfileId?: string;
  readonly authorityInstallationId?: string;
  readonly prepareAssistantModelPreference?: (request: z.infer<typeof AssistantModelPreferenceCommandRequestSchema>) => Promise<() => true>;
  readonly assistantSurface?: () => readonly Readonly<{ method: string; path: string }>[];
  readonly workflowSources?: WorkflowSourcePolicy;
  readonly assistantFactsSha256?: () => string;
  readonly assistantRevalidate?: (command: CommandRequest) => void;
  readonly failureResolution?: Readonly<{execute:typeof executeFailureResolution}>;
  readonly commandNotices?: Pick<NotificationInbox, "record">;
}

export interface CommandKernel {
  assistantAvailability(): ReturnType<typeof commandAssistantAvailability>;
  assistantManifest(): z.infer<typeof AssistantActionManifestSchema>;
  execute(input: unknown, parentCommandId?: string): CommandResult;
  executeStart(input: unknown): Promise<CommandResult>;
  executeRetry(request: RunBasicCommand, parentCommandId?: string): Promise<CommandResult>;
  executeWorkerPool(input: unknown, planOnly?: boolean): Promise<CommandResult>;
  executeAssistantModelPreference(input: unknown): Promise<CommandResult>;
}

type DispatchTime = { now: string; auditId: string };

function resolveWorkbook(dependencies: CommandKernelDependencies, repositories: AuthorityRepositories,
  request: Extract<CommandRequest, { type: "resolve-workbook-reference-row" | "resolve-workbook-row" }>, now: string): CommandApplication {
  switch (request.type) {
    case "resolve-workbook-reference-row": {
      if (dependencies.workbookRows?.resolveReference === undefined) return reject(request, "capability-unavailable", "Workbook reference row choices are unavailable.");
      requireStoredRunContract(dependencies, request, requireRun(repositories, request, request.target.runId));
      const result = dependencies.workbookRows.resolveReference(repositories, request, now);
      if ("state" in result) return applied(request, [{ family: "gate", runId: request.target.runId, gateId: request.target.gateId }, runTarget(request.target.runId)], []);
      return executeResolveGate(dependencies, repositories, {
        ...request, family: "gate", type: "resolve-gate",
        target: { runId: request.target.runId, expectedVersion: request.target.expectedVersion, gateId: request.target.gateId },
        payload: { result },
      }, { now, source: "workbook-reference" });
    }
    case "resolve-workbook-row": {
      requireStoredRunWorkflow(dependencies, request, requireRun(repositories, request, request.target.runId));
      if (dependencies.workbookRows === undefined) return reject(request, "capability-unavailable", "Workbook row choices are unavailable.");
      dependencies.workbookRows.resolve(repositories, request);
      return applied(request, [runTarget(request.target.runId)], []);
    }
  }
}

function dispatchRun(dependencies: CommandKernelDependencies, repositories: AuthorityRepositories,
  request: Extract<CommandRequest, { family: "run" }>, { now, auditId }: DispatchTime): CommandApplication {
  switch (request.type) {
    case "pause":
    case "resume": return executePauseResume(dependencies, repositories, request);
    case "retry":
      repositories.runtimeConfig.requireSettingsCurrent();
      return executeRetry(dependencies, repositories, request, now);
    case "cancel": return executeCancel(dependencies, repositories, request, { now, finishFencedWrite: true });
    case "delete": return executeDelete(dependencies, repositories, request, now);
    case "bump": return executeBump(dependencies, repositories, request, now);
    case "rename": return executePresentation(dependencies, repositories, request, now);
    case "resolve-workbook-reference-row":
    case "resolve-workbook-row": return resolveWorkbook(dependencies, repositories, request, now);
    case "recheck-write":
    case "resolve-write-absent":
    case "fail-read-back":
      return executeWriteResolution(dependencies, repositories, request, { now, auditId, receipt: dependencies.ensureReceipt, auditFor: cancelledAnswerAudit });
  }
  throw new Error("command dispatch fell through an exhaustive family/action switch");
}

function requireAdmission(repositories: AuthorityRepositories, request: CommandRequest) {
  if (repositories.runs.admission().state !== "open") reject(request, "policy-refused", "Relay is pausing work to quit.");
  repositories.runtimeConfig.requireSettingsCurrent();
}

function dispatchActive(dependencies: CommandKernelDependencies, repositories: AuthorityRepositories,
  request: CommandRequest, time: DispatchTime): CommandApplication {
  switch (request.family) {
    case "assistant-model-preference":
    case "failure-resolution":
    case "workflow-batch": return applyAdministrative(dependencies, repositories, request, time);
    case "application": return pauseApplication(dependencies, repositories, request);
    default: return dispatchOperator(dependencies, repositories, request, time);
  }
}

function dispatchOperator(dependencies: CommandKernelDependencies, repositories: AuthorityRepositories,
  request: Exclude<CommandRequest, { family: "assistant-model-preference" | "failure-resolution" | "workflow-batch" | "application" }>,
  time: DispatchTime): CommandApplication {
  const { now } = time;
  switch (request.family) {
    case "ocr-review": {
      if (request.requestedBy !== "local-operator" || request.source !== "dashboard") reject(request, "policy-refused", reviewRefusalText);
      const current = editableReview(dependencies, repositories, request);
      if (current.revision.revision !== request.target.expectedRevision) conflict(request, current.revision.revision, reviewRefusalText);
      const revision = repositories.ocrReviews.append(reviseOcrReview(current.revision, request, now), current.revision.revision);
      const updated = lifecycleRun(request, dependencies.lifecycle.transition({
        commandId: lifecycleCommandId("operator-ocr-review", request.commandId), runId: request.target.runId,
        expectedVersion: current.run.version, ocrReviewRevision: revision.revision, sourceCommandId: request.commandId,
      }));
      const target: TargetReference = { family: "ocr-review", runId: request.target.runId };
      return applied(request, [target, runTarget(request.target.runId)], [{ target, before: current.revision.revision, after: revision.revision },
        { target: runTarget(request.target.runId), before: current.run.version, after: updated.version }]);
    }
    case "start":
      requireAdmission(repositories, request);
      return executeStartRun(dependencies, repositories, request, now);
    case "worker-browser":
      if (["plan-worker-count", "spawn-worker", "resume-worker"].includes(request.type)) {
        repositories.runtimeConfig.requireSettingsCurrent();
      }
      return reject(request, "capability-unavailable", "Worker commands require the current asynchronous process owner.");
    case "gate": return executeResolveGate(dependencies, repositories, request, { now, source: "operator" });
    case "run": return dispatchRun(dependencies, repositories, request, time);
    case "notification":
      return executeNotification(repositories, request, now);
    case "intake": return reject(request, "capability-unavailable", "Spreadsheet intake is no longer available");
    case "settings":
      return executeSettings(dependencies, repositories, request);
  }
  throw new Error("command dispatch fell through an exhaustive family/action switch");
}

const admitCommand = (dependencies: CommandKernelDependencies, request: CommandRequest, parentCommandId?: string, preferenceCurrent?: () => true): CommandResult | undefined => {
  return dependencies.authority.withAuthorityTransaction((repositories) => {
    preferenceCurrent?.();
    if (request.family === "assistant-model-preference" && (request.requestedBy !== "local-operator"
      || request.source.startsWith("assistant") || dependencies.authorityProfileId !== request.target.profileId
      || repositories.assistantAuthorization.actionByCommand(request.commandId) !== undefined)) {
      reject(request, "invalid-state", "assistant-preference-operator-only");
    }
    if (request.family === "run" && request.type === "recheck-write") validateRecheckNumber(repositories, request);
    repositories.commands.assertIdentity(request, parentCommandId);
    repositories.commands.insert(request, parentCommandId);
    if (repositories.commandAudits.findByCommand(request.commandId) === undefined) return undefined;
    if (request.family === "assistant-model-preference") repositories.assistantModelPreference.get();
    return replay(dependencies, repositories, request, commandTime(dependencies));
  });
};

const failCommand = (dependencies: CommandKernelDependencies, error: unknown, request: CommandRequest, { admitted, parentCommandId }: { admitted: boolean; parentCommandId?: string | undefined }): CommandResult => {
  if (error instanceof CommandIdentityConflictError) return CommandResultSchema.parse({
    state: "rejected", commandId: request.commandId, code: "command-divergent", message: error.message,
  });
  const refusal = commandRefusal(error, request);
  if (!admitted) {
    if (refusal !== undefined) return refusal;
    throw error;
  }
  try {
    const outcome = refusal ?? unexpectedStartFailure(request, error);
    settleUnsettled(dependencies, request, outcome ?? (parentCommandId === undefined ? undefined : bulkChildFailure(request)), parentCommandId);
  } catch (settlementError) {
    throw new AggregateError([error, settlementError], `command ${request.commandId} failed and its outcome could not be recorded`, { cause: settlementError });
  }
  if (refusal !== undefined) return refusal;
  throw error;
};

const applyCommand = (dependencies: CommandKernelDependencies, request: CommandRequest, parentCommandId?: string, preferenceCurrent?: () => true): CommandResult => {
  let rollback: (() => void) | undefined;
  let commit: (() => void) | undefined;
  try {
    const result = dependencies.authority.withAuthorityTransaction((repositories) => {
      preferenceCurrent?.();
      const now = commandTime(dependencies);
      if (request.family === "run" && request.type === "retry") {
        repositories.commands.assertIdentity(request, parentCommandId);
        if (repositories.commandAudits.findByCommand(request.commandId) !== undefined) return replay(dependencies, repositories, request, now);
      }
      const journalRequest = request;
      const auditId = dependencies.ids.uuid();
      const application = request.family === "ocr-review" || request.family === "start" || request.family === "run" && (request.type === "retry" || request.type === "cancel" || request.type === "resume")
        ? withCanonicalRunCommandScope(repositories, request,
          () => dispatchActive(dependencies, repositories, request, { now, auditId }), parentCommandId)
        : dispatchActive(dependencies, repositories, request, { now, auditId });
      rollback = application.rollback;
      commit = application.commit;
      repositories.commandAudits.insert({
        auditId,
        request: journalRequest,
        result: application.result,
        completedAt: now,
        versionChanges: application.versionChanges,
        affectedDependencyIds: application.affectedDependencyIds,
        ...(application.cancelledSave === undefined ? {} : { cancelledSave: application.cancelledSave }),
        ...(application.writeResolution === undefined ? {} : {writeResolution:application.writeResolution}),
      });
      preferenceCurrent?.();
      application.afterAudit?.();
      if (application.settingsCurrent !== undefined) repositories.settingsCurrent.advance({
        ...application.settingsCurrent, commandId: request.commandId, auditId, committedAt: now,
      });
      return request.family === "notification" ? CommandResultSchema.parse({
        ...application.result,
        notificationReceipt: notificationCommandReceipt(request, application.versionChanges, now),
      }) : application.result;
    });
    const committedSettings = commit;
    rollback = undefined;
    commit = undefined;
    committedSettings?.();
    return result;
  } catch (error) {
    rollbackSettings(rollback, error, request);
    return failCommand(dependencies, error, request, { admitted: true, parentCommandId });
  }
};

const executeSync = (dependencies: CommandKernelDependencies, request: CommandRequest, parentCommandId?: string, preferenceCurrent?: () => true): CommandResult => {
  if (request.family === "assistant-model-preference" && preferenceCurrent === undefined) return CommandResultSchema.parse({
    state: "rejected", commandId: request.commandId, code: "capability-unavailable", message: "assistant-preference-unavailable",
  });
  if (parentCommandId !== undefined && request.family !== "run") throw new Error("command-group children must be run commands");
  if (request.family === "settings") return executeSettingsCommand(dependencies, request);
  try {
    const replayed = admitCommand(dependencies, request, parentCommandId, preferenceCurrent);
    if (replayed !== undefined) return replayed;
  } catch (error) {
    return failCommand(dependencies, error, request, { admitted: false, parentCommandId });
  }
  return applyCommand(dependencies, request, parentCommandId, preferenceCurrent);
};

const settleUnsettled = (dependencies: CommandKernelDependencies, request: CommandRequest, result: CommandResult | undefined, parentCommandId: string | undefined): void => {
  dependencies.authority.withAuthorityTransaction((repositories) => {
    if (!isAdmittedUnsettled(repositories, request)) return;
    if (result !== undefined) repositories.commandAudits.insert({ auditId: dependencies.ids.uuid(), request, result,
      completedAt: commandTime(dependencies), versionChanges: [], affectedDependencyIds: [] });
    if (parentCommandId !== undefined || request.family === "notification" || dependencies.commandNotices === undefined) return;
    if (result === undefined) dependencies.commandNotices.record({ kind: "command-unknown", commandId: request.commandId });
    else if (result.state === "rejected" || result.state === "conflict") {
      dependencies.commandNotices.record({ kind: "command-refused", commandId: request.commandId, outcome: result.state });
    }
  });
};

export function refuseInterruptedStarts(repositories: AuthorityRepositories, clock: Clock) {
  for (const request of repositories.commands.listStarts("admitted")) {
    if (!isAdmittedUnsettled(repositories, request)) continue;
    repositories.commandAudits.insert({
      auditId: lifecycleCommandId("interrupted-start", request.commandId), request, result: failedStart(request.commandId),
      completedAt: clock.now().toISOString(), versionChanges: [], affectedDependencyIds: [],
    });
  }
}

function startCommands(dependencies: CommandKernelDependencies, withCommandSerialization: Serialize) {
  return {
    async executeStart(input: unknown, intent?: "retry", parentCommandId?: string): Promise<CommandResult> {
      const request = intent === "retry" ? parseRetry(input) : StartCommandRequestSchema.parse(input);
      const key = request.family === "start" ? `start:${request.target.startPlanId}` : `retry:${request.target.runId}`;
      if (Buffer.byteLength(JSON.stringify(request)) > 256 * 1024) throw new Error("command-envelope-size-exceeded");
      return withCommandSerialization(key, async () => {
        let admitted = false;
        const assertEffectCurrent = (): true => { dependencies.assistantRevalidate?.(request); return true; };
        try {
          assertEffectCurrent();
          const replayed = admitCommand(dependencies, request, parentCommandId, assertEffectCurrent);
          if (replayed !== undefined) return replayed;
          admitted = true;
          const { scope, needsOcr } = dependencies.authority.withAuthorityTransaction(repositories => {
            return startPreparation(dependencies, repositories, request);
          });
          if (scope !== undefined && dependencies.preflight !== undefined) {
            try {
              await dependencies.preflight.prepare(scope, new AbortController().signal);
            } catch (error) {
              refusePreflight(error);
            }
            dependencies.preflight.assertReady(scope);
          }
          if (needsOcr) await dependencies.prepareOcrProvider?.(new AbortController().signal);
        } catch (error) {
          return failCommand(dependencies, error, request, { admitted, parentCommandId });
        }
        return applyCommand(dependencies, request, parentCommandId, assertEffectCurrent);
      });
    },
  };
}

function workerCommands(dependencies: CommandKernelDependencies, withCommandSerialization: Serialize): Pick<CommandKernel, "executeWorkerPool"> {
  const pool = dependencies.workerRuntime.pool;
  return {
    async executeWorkerPool(input: unknown, planOnly = false): Promise<CommandResult> {
      const request = CommandAdmissionRequestSchema.parse(input);
      if (Buffer.byteLength(JSON.stringify(request)) > 256 * 1024) throw new Error("command-envelope-size-exceeded");
      if (request.family !== "worker-browser") {
        throw new Error(
          `executeWorkerPool settles only worker-browser commands; received ${request.family}/${request.type}`,
        );
      }
      try {
        dependencies.assistantRevalidate?.(request);
        return await withCommandSerialization(
          `pool:${workerPoolSerializationKey(request)}`,
          () => {
            dependencies.assistantRevalidate?.(request);
            return executeWorkerPoolCommand(dependencies, pool, request, planOnly);
          },
        );
      } catch (error) {
        if (error instanceof CommandIdentityConflictError) return CommandResultSchema.parse({
          state: "rejected", commandId: request.commandId, code: "command-divergent", message: error.message,
        });
        if (error instanceof CommandRefusal) return error.result;
        throw error;
      }
    },
  };
}

export function createCommandKernel(dependencies: CommandKernelDependencies): CommandKernel {
  const serialize = createSerialization();
  const { executeStart } = startCommands(dependencies, serialize);
  return Object.freeze({
    assistantAvailability: () => availability(dependencies),
    assistantManifest: () => assistantManifest(dependencies),
    execute(input: unknown, parentCommandId?: string): CommandResult {
      const request = CommandAdmissionRequestSchema.parse(input);
      if (request.family === "assistant-model-preference") {
        if (Buffer.byteLength(JSON.stringify(request)) > 256 * 1024) throw new Error("Command request exceeds 256 KiB");
        return executeSync(dependencies, request, parentCommandId);
      }
      dependencies.assistantRevalidate?.(request);
      if (Buffer.byteLength(JSON.stringify(request)) > 256 * 1024) throw new Error("command-envelope-size-exceeded");
      return executeSync(dependencies, request, parentCommandId);
    },
    executeStart: (input: unknown) => executeStart(input),
    executeRetry: (request: RunBasicCommand, parentCommandId?: string) => executeStart(request, "retry", parentCommandId),
    executeAssistantModelPreference: (input: unknown) => executePreference(dependencies, input,
      (request, parent, current) => executeSync(dependencies, request, parent, current)),
    ...workerCommands(dependencies, serialize),
  });
}

export function cancelledAnswerAudit(repositories: AuthorityRepositories, commandId: string) {
  return repositories.commandAudits.findByCommand(commandId);
}
