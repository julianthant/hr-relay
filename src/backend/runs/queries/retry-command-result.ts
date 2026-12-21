import type { z } from "zod";
import { RetryCommandResultWireSchema, type RetryCommandResultWire } from "../../../models/dashboard/retry-command-result.js";
import { StandaloneOcrCanonicalInput } from "../../../models/workflows/standalone-ocr/input.js";
import { CommandIdentityConflictError, type CommandAuditRecordSchema, type CommandRequest } from "../../../rules/commands/commands.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { ActorId, CommandId, PositiveInt, RunId } from "../../../rules/identity/ids.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { validateNativeLifecycleRequest } from "../../storage/sqlite/native-lifecycle-request.js";
import { CanonicalRetrySourceRequestSchema } from "../../storage/sqlite/run-store-contracts.js";
import type { RunRecordService } from "../lifecycle/run-record-service.js";
import { isInterruptedRerunSource } from "../start/recovery-plan.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";

type RetryLookup = {
  readonly commandId: CommandId;
  readonly actor: ActorId;
  readonly target: { readonly runId: RunId; readonly expectedVersion: PositiveInt };
};
type Audit = z.infer<typeof CommandAuditRecordSchema>;
type Descriptors = { resolve(id: string): AnyWorkflowDescriptor | undefined };
type RetryAuthority = Pick<AuthorityDatabase, "withAuthorityReadSnapshot" | "authority">;
type LifecycleReads = Pick<RetryAuthority["authority"]["lifecycleJournal"], "getCommand" | "findAuditByCommand">;
type TopLevelCommandRead =
  | { readonly state: "read"; readonly request: CommandRequest | undefined }
  | { readonly state: "refused"; readonly reason: "command-identity-conflict" };

function matchesIntent(request: CommandRequest | undefined, { commandId, actor, target }: RetryLookup): boolean {
  return request?.family === "run" && request.type === "retry" && request.commandId === commandId
    && request.requestedBy === actor && request.source === "dashboard" && !("payload" in request)
    && request.reason === undefined && request.target.runId === target.runId
    && request.target.expectedVersion === target.expectedVersion;
}

function auditedSuccessor(audit: Audit, { commandId, target }: RetryLookup) {
  const { result, versionChanges, affectedDependencyIds } = audit;
  if (result.state !== "applied" || result.commandId !== commandId || result.affectedTargets.length !== 2
    || versionChanges.length !== 1 || affectedDependencyIds.length !== 0) return undefined;
  const [change] = versionChanges;
  if (change?.target.family !== "run" || change.before !== 0 || change.after !== 1) return undefined;
  const successor = change.target.runId;
  if (successor === target.runId || !result.affectedTargets.some(run => run.family === "run" && run.runId === target.runId)
    || !result.affectedTargets.some(run => run.family === "run" && run.runId === successor)) return undefined;
  return successor;
}

function matchingLifecycleCommand(journal: LifecycleReads, id: CommandId, { commandId, target }: RetryLookup) {
  const command = journal.getCommand(id);
  if (command === undefined || !("kind" in command) || command.kind !== "run-lifecycle" || command.operation !== "retry") return undefined;
  validateNativeLifecycleRequest(command);
  const request = CanonicalRetrySourceRequestSchema.parse(command.request);
  if (command.commandId !== id || request.sourceCommandId !== commandId || request.runId !== target.runId
    || request.expectedVersion !== target.expectedVersion) return undefined;
  return command;
}

function matchesLifecycleSettlement(journal: LifecycleReads, lookup: RetryLookup, successorRunId: RunId): boolean {
  const id = lifecycleCommandId("operator-retry", lookup.commandId);
  const command = matchingLifecycleCommand(journal, id, lookup);
  if (command === undefined) return false;
  const settled = journal.findAuditByCommand(id);
  return settled !== undefined && "kind" in settled && settled.kind === "run-lifecycle"
    && canonicalJsonStringify(settled.request) === canonicalJsonStringify(command)
    && settled.result.kind === "run" && settled.result.runId === successorRunId
    && settled.result.appliedVersion === 1 && settled.result.continuation === undefined;
}

function retriedSource(reader: Pick<RunRecordService, "read">, descriptors: Descriptors, repositories: RetryAuthority["authority"],
  { runId, expectedVersion }: RetryLookup["target"]) {
  const source = reader.read(runId);
  if (source.state !== "present" || source.run.version !== expectedVersion) return undefined;
  const { envelope, lifecycle } = source.run;
  if (envelope.runId !== runId || envelope.parent !== undefined || lifecycle.state !== "terminal"
    || (lifecycle.outcome !== "failed" && lifecycle.outcome !== "cancelled")) return undefined;
  const descriptor = descriptors.resolve(envelope.workflow);
  if (descriptor?.canonicalInput !== StandaloneOcrCanonicalInput || descriptor.id !== envelope.workflow
    || descriptor.version !== envelope.descriptorVersion || descriptor.contractFingerprint !== envelope.contractFingerprint
    || isInterruptedRerunSource(repositories, source.run)) return undefined;
  return source.run;
}

function matchesRunLineage(reader: Pick<RunRecordService, "read">,
  source: NonNullable<ReturnType<typeof retriedSource>>, successorRunId: RunId): boolean {
  const next = reader.read(successorRunId);
  if (next.state !== "present") return false;
  const { envelope } = source;
  const successor = next.run.envelope;
  return successor.runId === successorRunId && successor.retryOf === envelope.runId && successor.parent === undefined
    && successor.workflow === envelope.workflow && successor.itemId === envelope.itemId
    && successor.attempt > envelope.attempt && next.run.sessionId === source.sessionId;
}

function readTopLevelCommand(database: RetryAuthority, id: CommandId): TopLevelCommandRead {
  try {
    return { state: "read", request: database.authority.commands.get(id) };
  } catch (error) {
    if (error instanceof CommandIdentityConflictError) return { state: "refused", reason: "command-identity-conflict" };
    throw error;
  }
}

export function createRetryCommandResultQuery(database: RetryAuthority, reader: Pick<RunRecordService, "read">,
  descriptors: Descriptors) {
  return (lookup: RetryLookup): RetryCommandResultWire => {
    const { commandId: id, target } = lookup;
    return database.withAuthorityReadSnapshot(() => {
      if (database.authority.commands.parentId(id) !== null) return { state: "unavailable" };
      const command = readTopLevelCommand(database, id);
      if (command.state === "refused") return { state: "unavailable" };
      const { request } = command;
      if (!matchesIntent(request, lookup)) return { state: "unavailable" };
      const audit = database.authority.commandAudits.findByCommand(id);
      if (audit === undefined || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(request)) return { state: "unavailable" };
      const successorRunId = auditedSuccessor(audit, lookup);
      if (successorRunId === undefined) return { state: "unavailable" };
      const source = retriedSource(reader, descriptors, database.authority, target);
      if (source === undefined || !matchesRunLineage(reader, source, successorRunId)
        || !matchesLifecycleSettlement(database.authority.lifecycleJournal, lookup, successorRunId)) return { state: "unavailable" };
      const result = RetryCommandResultWireSchema.safeParse({ state: "recorded", commandId: id, target, successorRunId });
      if (!result.success) throw new Error("retry-command-result-invalid-record", { cause: result.error });
      return result.data;
    });
  };
}
