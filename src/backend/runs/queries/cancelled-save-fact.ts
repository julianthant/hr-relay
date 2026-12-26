import type { RunRecord } from "../../../models/run/record.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";

export function cancelledUnresolvedSave(repositories: AuthorityRepositories, run: RunRecord): boolean {
  const { lifecycle } = run;
  if (lifecycle.state !== "terminal" || lifecycle.outcome !== "cancelled") return false;
  return repositories.writeIntents.listByRun(run.envelope.runId)
    .some(intent => intent.status === "parked" || intent.status === "attempting");
}
