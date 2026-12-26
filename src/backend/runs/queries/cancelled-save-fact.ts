import { cancelledSave, pendingCancelledAnswer } from "../../storage/sqlite/cancelled-save.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";

export function needsSaveAnswer(source: Parameters<typeof pendingCancelledAnswer>[0], run: RunRecord, now: string): boolean {
  const save = cancelledSave(source.repositories, run);
  return save !== undefined && pendingCancelledAnswer(source, run, save.intent, now) === undefined;
}

export function cancelledUnresolvedSave(repositories: AuthorityRepositories, run: RunRecord): boolean {
  const { lifecycle } = run;
  if (lifecycle.state !== "terminal" || lifecycle.outcome !== "cancelled") return false;
  return repositories.writeIntents.listByRun(run.envelope.runId)
    .some(intent => intent.status === "parked" || intent.status === "attempting");
}
