import { CommandRequestSchema } from "../../../rules/commands/commands.js";
import { CommandIdSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { ResumeCommandResultWireSchema, type ResumeCommandResultWire } from "../../../models/dashboard/resume-command-result.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";

export function createResumeCommandResultQuery(database: AuthorityDatabase) {
  return (commandId: string): ResumeCommandResultWire => {
    const id = CommandIdSchema.parse(commandId);
    return database.withAuthorityReadSnapshot(() => {
      const request = CommandRequestSchema.safeParse(database.authority.commands.get(id));
      if (!request.success || request.data.family !== "run" || request.data.type !== "resume"
        || request.data.requestedBy !== LOCAL_OPERATOR_ACTOR_ID) return { state: "unavailable" };
      const audit = database.authority.commandAudits.findByCommand(id);
      if (audit === undefined || (audit.result.state !== "applied" && audit.result.state !== "already-applied")) return { state: "unavailable" };
      if (canonicalJsonStringify(audit.request) !== canonicalJsonStringify(request.data)) throw new Error("resume-command-result-request-mismatch");
      const changes = audit.versionChanges.flatMap(change => change.target.family === "run"
        ? [{ runId: change.target.runId, before: change.before, after: change.after }] : []);
      return ResumeCommandResultWireSchema.parse({ state: "recorded", commandId: id,
        target: { runId: request.data.target.runId, expectedVersion: request.data.target.expectedVersion }, changes });
    });
  };
}
