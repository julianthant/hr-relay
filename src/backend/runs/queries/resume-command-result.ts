import type { z } from "zod";
import type { CommandAuditRecordSchema } from "../../../rules/commands/commands.js";
import { CommandIdSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { ResumeCommandResultWireSchema, type ResumeCommandResultWire } from "../../../models/dashboard/resume-command-result.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";

type CommandAudit = z.infer<typeof CommandAuditRecordSchema>;

function resumeChanges(commandId: string, audit: CommandAudit) {
  if (audit.result.state !== "applied" && audit.result.state !== "already-applied") return undefined;
  if (audit.result.commandId !== commandId) throw new Error("resume-command-result-audit-names-another-command");
  const changes = audit.versionChanges.map(change => {
    if (change.target.family !== "run") throw new Error("resume-command-result-non-run-change");
    return { runId: change.target.runId, before: change.before, after: change.after };
  });
  const changed = new Set(changes.map(change => change.runId));
  const affected = audit.result.affectedTargets;
  if (changed.size !== changes.length || affected.length !== changed.size
    || !affected.every(target => target.family === "run" && changed.delete(target.runId))) {
    throw new Error("resume-command-result-targets-differ-from-changes");
  }
  return changes;
}

export function createResumeCommandResultQuery(database: AuthorityDatabase) {
  return (commandId: string): ResumeCommandResultWire => {
    const id = CommandIdSchema.parse(commandId);
    return database.withAuthorityReadSnapshot(() => {
      const request = database.authority.commands.readForNotice(id)?.request;
      if (request?.family !== "run" || request.type !== "resume" || request.requestedBy !== LOCAL_OPERATOR_ACTOR_ID) return { state: "unavailable" };
      const audit = database.authority.commandAudits.findByCommand(id);
      if (audit === undefined) return { state: "unavailable" };
      if (canonicalJsonStringify(audit.request) !== canonicalJsonStringify(request)) throw new Error("resume-command-result-request-mismatch");
      const changes = resumeChanges(id, audit);
      if (changes === undefined) return { state: "unavailable" };
      const result = ResumeCommandResultWireSchema.safeParse({ state: "recorded", commandId: id,
        target: { runId: request.target.runId, expectedVersion: request.target.expectedVersion }, changes });
      if (!result.success) throw new Error("resume-command-result-invalid-record", { cause: result.error });
      return result.data;
    });
  };
}
