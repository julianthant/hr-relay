import { IntakeCommandRequestSchema } from "../../../rules/commands/commands.js";
import { CommandIdSchema, IntakeSessionIdSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { IntakeCommandResultWireSchema, type IntakeCommandResultWire } from "../../../models/dashboard/workbooks.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";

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
      const applied = audit.result.state === "applied" || audit.result.state === "already-applied";
      const changes = audit.versionChanges.filter(change => change.target.family === "intake");
      if (changes.length > 1 || changes.some(change => change.target.family !== "intake" || change.target.intakeSessionId !== session
        || change.after !== change.before + 1) || !applied && changes.length !== 0) {
        throw new Error("intake-command-result-version-mismatch");
      }
      const appliedVersion = changes[0]?.after ?? null;
      return IntakeCommandResultWireSchema.parse({ state: "recorded", request: request.data, result: audit.result, appliedVersion });
    });
  };
}
