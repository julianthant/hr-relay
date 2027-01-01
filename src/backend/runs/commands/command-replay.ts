import { ProtectedSettingsReadbackSchema } from "../../../models/config/protected-settings.js";
import { type CommandRequest, type CommandResult, CommandResultSchema, deriveSettingsCommandFingerprint } from "../../../rules/commands/commands.js";
import { FingerprintSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { OcrReviewRefusedError } from "../../processing/ocr/review-authority.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { readOcrReviewAuthority, readOcrSnapshotsAuthority } from "../lifecycle/ocr-review-authority.js";
import type { SubmittedStart } from "./run-worker-capacity.js";
import type { CommandKernelDependencies } from "./command-kernel.js";
import { notificationCommandReceipt } from "./notification-commands.js";
import { z } from "zod";

const OrdinarySettingsReplayVerificationSchema = z.strictObject({
  revision: z.number().int().positive(),
  settingsFingerprint: FingerprintSchema,
});

const ProtectedSettingsReplayVerificationSchema = ProtectedSettingsReadbackSchema;

export function commandAudit(repositories: AuthorityRepositories, request: CommandRequest) {
  return repositories.commandAudits.findByCommand(request.commandId);
}

export function hasSettledRetry(repositories: AuthorityRepositories, request: CommandRequest, parentCommandId?: string): boolean {
  if (request.family !== "run" || request.type !== "retry") return false;
  repositories.commands.assertIdentity(request, parentCommandId);
  return commandAudit(repositories, request) !== undefined;
}

export function createdByStart(repositories: AuthorityRepositories, { request, result }: SubmittedStart) {
  const source = repositories.commands.get(request.commandId);
  const audit = commandAudit(repositories, request);
  const plan = repositories.startPlans.get(request.target.startPlanId);
  if (source?.family !== "start" || result.state !== "applied" || result.commandId !== request.commandId
    || audit?.result.state !== "applied" || plan?.consumedBy?.commandId !== request.commandId
    || plan.workflowId !== request.target.workflowId || canonicalJsonStringify(source) !== canonicalJsonStringify(request)
    || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(request)
    || canonicalJsonStringify(audit.result) !== canonicalJsonStringify(result)) throw new Error("launch-failure-start-mismatch");
  const created = new Set(audit.versionChanges.flatMap(({ target, before, after }) =>
    target.family === "run" && before === 0 && after === 1 ? [target.runId] : []));
  return result.affectedTargets.flatMap(target => target.family === "run" && created.has(target.runId) ? [target.runId] : []);
}

export function parkedCheckSnapshot(repositories: AuthorityRepositories, source: CommandRequest) {
  if (source.family !== "run" || (source.type !== "recheck-write" && source.type !== "resolve-write-absent")) return undefined;
  const audit = commandAudit(repositories, source);
  const intent = audit?.writeResolution;
  if (audit?.result.state !== "applied" || audit.cancelledSave !== undefined || intent?.status !== "parked" || intent.recheck === undefined
    || intent.recheck.commandId !== source.commandId || intent.recheck.auditId !== audit.auditId
    || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(source)) return undefined;
  return { ...intent, recheck: intent.recheck };
}

export function authenticatedRunEdit(repositories: AuthorityRepositories, source: CommandRequest, runId: string,
  version: number): source is CommandRequest & { family: "run"; type: "rename" | "bump" | "resume" | "pause" } {
  const expectedVersion = version - 1;
  const target = { family: "run", runId };
  if (source.family !== "run" || (source.type !== "rename" && source.type !== "bump" && source.type !== "resume" && source.type !== "pause")
    || source.requestedBy !== LOCAL_OPERATOR_ACTOR_ID || source.target.runId !== runId
    || source.target.expectedVersion !== expectedVersion) return false;
  const audit = commandAudit(repositories, source);
  return audit?.result.state === "applied" && audit.result.commandId === source.commandId
    && canonicalJsonStringify(audit.request) === canonicalJsonStringify(source)
    && canonicalJsonStringify(audit.result.affectedTargets) === canonicalJsonStringify([target])
    && canonicalJsonStringify(audit.versionChanges) === canonicalJsonStringify([{ target, before: expectedVersion, after: version }]);
}

export function replay(
  dependencies: Pick<CommandKernelDependencies, "settings"> & Partial<Pick<CommandKernelDependencies, "lifecycle">>,
  repositories: AuthorityRepositories,
  request: CommandRequest,
  now: string,
): CommandResult {
  const audit = commandAudit(repositories, request);
  if (audit === undefined) {
    throw new Error(
      `command ${request.commandId} is journaled but has no recorded outcome; refusing to guess what it did`,
    );
  }
  if (audit.result.state === "rejected" || audit.result.state === "conflict" || audit.result.state === "confirmation-required") return audit.result;
  verifyOcrReplay(dependencies, repositories, request);
  if (audit.result.state !== "applied") {
    throw new Error(
      `command ${request.commandId} recorded outcome ${audit.result.state}; only applied or refused commands are journaled`,
    );
  }
  if (request.family === "start") verifyStartReplay(repositories, request, now);
  const settingsVerification = request.family === "settings"
    ? verifySettingsReplay(dependencies, request, audit.request, audit.result) : undefined;
  return CommandResultSchema.parse({
    state: "already-applied",
    commandId: request.commandId,
    affectedTargets: audit.result.affectedTargets,
    ...(audit.result.noChange === undefined ? {} : { noChange: audit.result.noChange }),
    ...(request.family === "notification" ? { notificationReceipt: notificationCommandReceipt(request, audit.versionChanges, audit.completedAt) } : {}),
    ...(settingsVerification?.kind === "ordinary" ? {
      restartRequired: audit.result.restartRequired,
      settingsRevision: settingsVerification.value.revision,
      settingsFingerprint: settingsVerification.value.settingsFingerprint,
    } : settingsVerification?.kind === "protected" ? {
      restartRequired: false,
      revision: settingsVerification.value.revision,
      entries: settingsVerification.value.entries,
    } : {}),
  });
}

function verifyOcrReplay(
  dependencies: Pick<CommandKernelDependencies, "settings"> & Partial<Pick<CommandKernelDependencies, "lifecycle">>,
  repositories: AuthorityRepositories,
  request: CommandRequest,
) {
  if (request.family === "ocr-review" || request.family === "gate" && request.payload.ocrApproval !== undefined) {
    if (dependencies.lifecycle === undefined) throw new OcrReviewRefusedError();
    const review = readOcrReviewAuthority(repositories, dependencies.lifecycle, request.target.runId);
    if (review === undefined) throw new OcrReviewRefusedError();
    if (request.family === "ocr-review") {
      const revision = repositories.ocrReviews.revision(request.target.runId, request.target.expectedRevision + 1);
      if (revision?.origin.kind !== "command" || revision.origin.commandId !== request.commandId) throw new OcrReviewRefusedError();
    } else if (!readOcrSnapshotsAuthority(repositories, review).some(snapshot => snapshot.snapshotId === request.commandId)) throw new OcrReviewRefusedError();
  }
}

function verifyStartReplay(repositories: AuthorityRepositories, request: Extract<CommandRequest, { family: "start" }>, now: string) {
  const revalidation = repositories.startPlans.consume({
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
  if (revalidation.state !== "already-consumed") {
    throw new Error(
      `replay of start command ${request.commandId} could not revalidate plan `
      + `${request.target.startPlanId} (${revalidation.state}); the durable record is inconsistent`,
    );
  }
}

function verifySettingsReplay(
  dependencies: Pick<CommandKernelDependencies, "settings"> & Partial<Pick<CommandKernelDependencies, "lifecycle">>,
  request: Extract<CommandRequest, { family: "settings" }>,
  journaled: Parameters<typeof deriveSettingsCommandFingerprint>[0], result: Extract<CommandResult, { state: "applied" | "already-applied" }>,
):
    | Readonly<{ kind: "ordinary"; value: z.infer<typeof OrdinarySettingsReplayVerificationSchema> }>
    | Readonly<{ kind: "protected"; value: z.infer<typeof ProtectedSettingsReplayVerificationSchema> }> {
  if (dependencies.settings === undefined) {
    throw new Error(
      `settings/${request.type} replay reached a composition with no settings application executor`,
    );
  }
  if (request.type === "apply-settings"
    && deriveSettingsCommandFingerprint(journaled) !== deriveSettingsCommandFingerprint(request)) {
    throw new Error(`settings replay ${request.commandId} does not match its immutable result`);
  }
  const verification = request.type === "apply-settings"
    ? { kind: "ordinary" as const, value: OrdinarySettingsReplayVerificationSchema.parse({
      revision: result.settingsRevision, settingsFingerprint: result.settingsFingerprint,
    }) }
    : { kind: "protected" as const, value: ProtectedSettingsReplayVerificationSchema.parse(dependencies.settings.reconcileReplay(request)) };
  const verified = verification.value;
  const expectedRevision = request.target.expectedRevision + 1;
  const verifiedRevision = "revision" in verified ? verified.revision : undefined;
  if (("state" in verified && verified.state !== "applied") || verifiedRevision !== expectedRevision) {
    throw new Error(
      `settings replay ${request.commandId} verified revision ${String(verifiedRevision)}; `
      + `exactly ${String(expectedRevision)} was required`,
    );
  }
  return verification;
}

export function isAdmittedUnsettled(repositories: AuthorityRepositories, request: CommandRequest): boolean {
  const journaled = repositories.commands.get(request.commandId);
  return journaled !== undefined && canonicalJsonStringify(journaled) === canonicalJsonStringify(request)
    && repositories.commandAudits.findByCommand(request.commandId) === undefined;
}
