import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { preflightRunnerTimeout } from "../../../models/preflight/preflight.js";
import { IsoInstantSchema } from "../../../rules/identity/ids.js";
import { PreflightAdmissionRefusal, PreflightEvidenceExpiredError } from "../../../rules/preflight/preflight-admission.js";
import { OcrReviewRefusedError } from "../../processing/ocr/review-authority.js";
import { AuthorityWriterBusyError } from "../../storage/sqlite/authority-errors.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { executeFailureResolution } from "../lifecycle/failure-resolution.js";
import type { CommandKernelDependencies } from "./command-kernel.js";
import { CommandRefusal, conflict, reject } from "./command-refusal.js";
import type { z } from "zod";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { EditableSettingsOverrideSchema } from "../../../models/config/schema.js";
import type { ProtectedSettingsReadback } from "../../../models/config/protected-settings.js";
import { CommandResultSchema, type CommandRequest, type CommandResult } from "../../../rules/commands/commands.js";
import type { TargetReference, VersionChange } from "../lifecycle/run-fan-out.js";

export interface CommandApplication {
  readonly result: CommandResult;
  readonly versionChanges: readonly VersionChange[];
  readonly affectedDependencyIds: readonly string[];
  readonly writeResolution?: WriteIntentRecord;
  readonly cancelledSave?: import("../../../rules/commands/commands.js").CommandAuditRecord["cancelledSave"];
  readonly afterAudit?: () => void;
  readonly rollback?: () => void;
  readonly commit?: () => void;
  readonly settingsCurrent?: Readonly<{
    revision: number;
    settingsFingerprint: string;
    commandFingerprint: string;
    settings: z.infer<typeof EditableSettingsOverrideSchema>;
  }>;
}

export function applied(
  request: CommandRequest,
  affectedTargets: readonly TargetReference[],
  versionChanges: readonly VersionChange[],
  { affectedDependencyIds = [], settingsResult }: {
    affectedDependencyIds?: readonly string[];
    settingsResult?: Readonly<
      | { kind: "ordinary"; revision: number; settingsFingerprint: string; restartRequired: boolean }
      | { kind: "protected"; readback: ProtectedSettingsReadback }
    >;
  } = {},
): CommandApplication {
  return Object.freeze({
    result: CommandResultSchema.parse({
      state: "applied",
      commandId: request.commandId,
      affectedTargets,
      ...(request.family === "notification" && "members" in request.target && request.target.matchingCount === 0 && affectedTargets.length === 0
        ? { noChange: "no-matching-notifications" } : {}),
      ...(settingsResult?.kind === "ordinary" ? {
        restartRequired: settingsResult.restartRequired,
        settingsRevision: settingsResult.revision,
        settingsFingerprint: settingsResult.settingsFingerprint,
      } : settingsResult?.kind === "protected" ? {
        restartRequired: false,
        revision: settingsResult.readback.revision,
        entries: settingsResult.readback.entries,
      } : {}),
    }),
    versionChanges,
    affectedDependencyIds,
  });
}

export function commandTime(dependencies: CommandKernelDependencies) {
  return IsoInstantSchema.parse(dependencies.clock.now().toISOString());
}

export function commandRefusal(error: unknown, request: CommandRequest) {
  return error instanceof PreflightAdmissionRefusal ? CommandResultSchema.parse({ state: "rejected", commandId: request.commandId, code: request.family !== "start" ? "capability-unavailable"
    : preflightRunnerTimeout(error) !== undefined ? "PREFLIGHT_TIMEOUT"
    : error instanceof PreflightEvidenceExpiredError ? "PREFLIGHT_EVIDENCE_EXPIRED"
    : error.reason === "observation-changed" || error.reason === "stale" ? "RUN_START_READINESS_CHANGED"
    : error.reason === "blocked" ? "RUN_START_READINESS_BLOCKED" : "RUN_START_READINESS_UNAVAILABLE", message: error.message })
    : error instanceof CommandRefusal ? error.result
    : error instanceof OcrReviewRefusedError ? CommandResultSchema.parse({ state: "rejected", commandId: request.commandId,
      code: error.code, message: ERROR_CATALOG.OCR_REVIEW_REFUSED.text })
    : undefined;
}

export function applyAdministrative(dependencies: CommandKernelDependencies, repositories: AuthorityRepositories,
  request: Extract<CommandRequest, { family: "assistant-model-preference" | "failure-resolution" | "workflow-batch" }>,
  { now, auditId }: { now: string; auditId: string }): CommandApplication {
  switch (request.family) {
    case "assistant-model-preference": {
      if (request.requestedBy !== "local-operator" || request.source.startsWith("assistant")
        || repositories.assistantAuthorization.actionByCommand(request.commandId) !== undefined
        || dependencies.authorityProfileId !== request.target.profileId) reject(request, "invalid-state", "assistant-preference-operator-only");
      const prior = repositories.assistantModelPreference.get();
      const revision = prior?.revision ?? 0;
      if (revision !== request.target.expectedRevision) conflict(request, revision, "assistant-preference-cas-conflict");
      const nextRevision = revision + 1;
      const target = { family: "assistant-model-preference" as const, profileId: request.target.profileId, revision: nextRevision };
      return { ...applied(request, [target], [{ target, before: revision, after: nextRevision }]), afterAudit: () => {
        repositories.assistantModelPreference.setByCommand({ format: 1, id: "current", profileId: request.target.profileId,
          revision: nextRevision, preference: request.payload, commandId: request.commandId, auditId, updatedAt: now });
      } };
    }
    case "failure-resolution": return (dependencies.failureResolution?.execute ?? executeFailureResolution)(repositories, request, now);
    case "workflow-batch": {
      const batch = repositories.runSessions.get(request.target.batchId);
      if (batch === undefined) reject(request, "target-not-found", "Workflow batch no longer exists.");
      if (batch.version !== request.target.expectedVersion) conflict(request, batch.version, "Batch presentation changed; reload and try again.");
      const updated = repositories.runSessions.setGrouping(batch.sessionId, batch.version, request.payload.groupInQueue);
      const target = { family: "workflow-batch", batchId: batch.sessionId };
      return applied(request, [target], [{ target, before: batch.version, after: updated.version }]);
    }
  }
}

export function unexpectedStartFailure(request: CommandRequest, error: unknown) {
  if (request.family !== "start") return undefined;
  const seen = new Set<Error>();
  while (error instanceof Error && !seen.has(error)) {
    if (error instanceof AuthorityWriterBusyError) return undefined;
    if ("errcode" in error && typeof error.errcode === "number" && [5, 6].includes(error.errcode & 0xff)) return undefined;
    seen.add(error);
    error = error.cause;
  }
  return failedStart(request.commandId);
}

export function failedStart(commandId: string) {
  return CommandResultSchema.parse({ state: "rejected", commandId, code: "RUN_START_FAILED", message: ERROR_CATALOG.RUN_START_FAILED.text });
}

export function bulkChildFailure(request: CommandRequest) {
  return CommandResultSchema.parse({ state: "rejected", commandId: request.commandId, code: "bulk-child-errored", message: ERROR_CATALOG.BULK_CHILD_ERRORED.text });
}

export function rollbackSettings(rollback: (() => void) | undefined, error: unknown, request: CommandRequest) {
  if (rollback !== undefined) {
    try {
      rollback();
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        `command ${request.commandId} failed and its settings-file rollback also failed`,
        { cause: rollbackError },
      );
    }
  }
}
