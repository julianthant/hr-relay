import type { z } from "zod";
import { RetryCommandResultWireSchema, type RetryCommandResultWire } from "../../../models/dashboard/retry-command-result.js";
import { StandaloneOcrCanonicalInput } from "../../../models/workflows/standalone-ocr/input.js";
import { CommandIdentityConflictError, type CommandAuditRecordSchema, type CommandRequest } from "../../../rules/commands/commands.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { ActorId, CommandId, PositiveInt, RunId } from "../../../rules/identity/ids.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import type { RunRecordService } from "../lifecycle/run-record-service.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";

type RetryLookup = {
  readonly commandId: CommandId;
  readonly actor: ActorId;
  readonly target: { readonly runId: RunId; readonly expectedVersion: PositiveInt };
};
type Audit = z.infer<typeof CommandAuditRecordSchema>;
type Descriptors = { resolve(id: string): AnyWorkflowDescriptor | undefined };
type RetryAuthority = Pick<AuthorityDatabase, "withAuthorityReadSnapshot" | "authority">;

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

function retriedSource(reader: Pick<RunRecordService, "read">, descriptors: Descriptors,
  { runId, expectedVersion }: RetryLookup["target"]) {
  const source = reader.read(runId);
  if (source.state !== "present" || source.run.version !== expectedVersion) return undefined;
  const { envelope, lifecycle } = source.run;
  if (envelope.runId !== runId || envelope.parent !== undefined || lifecycle.state !== "terminal" || lifecycle.outcome === "done") return undefined;
  const descriptor = descriptors.resolve(envelope.workflow);
  if (descriptor?.canonicalInput !== StandaloneOcrCanonicalInput || descriptor.id !== envelope.workflow
    || descriptor.version !== envelope.descriptorVersion || descriptor.contractFingerprint !== envelope.contractFingerprint) return undefined;
  return source.run;
}

function matchesRunLineage(reader: Pick<RunRecordService, "read">, descriptors: Descriptors,
  target: RetryLookup["target"], successorRunId: RunId): boolean {
  const source = retriedSource(reader, descriptors, target);
  if (source === undefined) return false;
  const next = reader.read(successorRunId);
  if (next.state !== "present") return false;
  const { envelope } = source;
  const successor = next.run.envelope;
  return successor.runId === successorRunId && successor.retryOf === target.runId && successor.parent === undefined
    && successor.workflow === envelope.workflow && successor.itemId === envelope.itemId
    && successor.attempt > envelope.attempt && next.run.sessionId === source.sessionId;
}

function readTopLevelCommand(database: RetryAuthority, id: CommandId): CommandRequest | undefined {
  try {
    return database.authority.commands.get(id);
  } catch (error) {
    if (error instanceof CommandIdentityConflictError) return undefined;
    throw error;
  }
}

export function createRetryCommandResultQuery(database: RetryAuthority, reader: Pick<RunRecordService, "read">,
  descriptors: Descriptors) {
  return (lookup: RetryLookup): RetryCommandResultWire => {
    const { commandId: id, target } = lookup;
    return database.withAuthorityReadSnapshot(() => {
      if (database.authority.commands.parentId(id) !== null) return { state: "unavailable" };
      const request = readTopLevelCommand(database, id);
      if (!matchesIntent(request, lookup)) return { state: "unavailable" };
      const audit = database.authority.commandAudits.findByCommand(id);
      if (audit === undefined || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(request)) return { state: "unavailable" };
      const successorRunId = auditedSuccessor(audit, lookup);
      if (successorRunId === undefined || !matchesRunLineage(reader, descriptors, target, successorRunId)) return { state: "unavailable" };
      const result = RetryCommandResultWireSchema.safeParse({ state: "recorded", commandId: id, target, successorRunId });
      if (!result.success) throw new Error("retry-command-result-invalid-record", { cause: result.error });
      return result.data;
    });
  };
}
