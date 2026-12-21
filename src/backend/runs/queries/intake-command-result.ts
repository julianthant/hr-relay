import { IntakeCommandRequestSchema, type CommandAuditRecord } from "../../../rules/commands/commands.js";
import { CommandIdSchema, IntakeSessionIdSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { IntakeCommandResultWireSchema, type IntakeCommandResultWire } from "../../../models/dashboard/workbooks.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";

function enqueueTargetsHold(audit: CommandAuditRecord, targets: Extract<CommandAuditRecord["result"], { state: "applied" | "already-applied" }>["affectedTargets"]): boolean {
  const runs = new Set(targets.flatMap(target => target.family === "run" ? [target.runId] : []));
  return runs.size > 0 && targets.length === runs.size + 1
    && audit.versionChanges.every(({ target }) => target.family === "intake" || target.family === "run" && runs.delete(target.runId))
    && runs.size === 0;
}

function intakeVersion(change: CommandAuditRecord["versionChanges"][number] | undefined, session: string, expectedVersion?: number) {
  if (change === undefined) return { appliedVersion: null };
  if (change.target.family !== "intake" || change.target.intakeSessionId !== session) throw new Error("intake-command-result-target-mismatch");
  const before: number = change.before;
  if (expectedVersion !== undefined && before !== expectedVersion) throw new Error("intake-command-result-version-mismatch");
  if (change.after === before) return { appliedVersion: null, noOpVersion: change.after };
  if (change.after !== before + 1) throw new Error("intake-command-result-version-mismatch");
  return { appliedVersion: change.after };
}

function auditedVersion(audit: CommandAuditRecord, request: ReturnType<typeof IntakeCommandRequestSchema.parse>) {
  const { result } = audit;
  const enqueue = request.type === "enqueue-intake-manifest";
  const applied = result.state === "applied" || result.state === "already-applied";
  const changes = audit.versionChanges.filter(change => change.target.family === "intake");
  const otherVersionChanges = audit.versionChanges.length !== changes.length;
  if (audit.affectedDependencyIds.length !== 0 || audit.writeResolution !== undefined || audit.parkedWriteCheck !== undefined
    || otherVersionChanges && (!applied || !enqueue)
    || changes.length > 1) {
    throw new Error("intake-command-result-version-mismatch");
  }
  if (applied && enqueue && !enqueueTargetsHold(audit, result.affectedTargets)) {
    throw new Error("intake-command-result-target-mismatch");
  }
  const exactRevision = enqueue || request.type === "inspect-intake" && request.payload.comparisonManifestId !== undefined;
  return intakeVersion(changes[0], request.target.intakeSessionId, exactRevision ? request.target.expectedVersion : undefined);
}

export function createIntakeCommandResultQuery(database: AuthorityDatabase) {
  return (sessionId: string, commandId: string): IntakeCommandResultWire => {
    const session = IntakeSessionIdSchema.parse(sessionId), id = CommandIdSchema.parse(commandId);
    return database.withAuthorityReadSnapshot(() => {
      const stored = database.authority.commands.get(id);
      const request = IntakeCommandRequestSchema.safeParse(stored);
      if (!request.success || request.data.requestedBy !== LOCAL_OPERATOR_ACTOR_ID
        || request.data.target.intakeSessionId !== session) return { state: "unavailable" };
      const audit = database.authority.commandAudits.findByCommand(id);
      if (audit === undefined) return { state: "unavailable" };
      if (canonicalJsonStringify(audit.request) !== canonicalJsonStringify(request.data)) throw new Error("intake-command-result-request-mismatch");
      return IntakeCommandResultWireSchema.parse({
        state: "recorded", request: request.data, result: audit.result,
        ...auditedVersion(audit, request.data),
      });
    });
  };
}
