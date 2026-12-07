import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { interruptTransition } from "../../../rules/runs/run-interrupt.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { captureDelegationResume } from "../../storage/sqlite/delegation-retry-lineage.js";
import { requireLifecycleApplied } from "./run-lifecycle-outcome.js";
import type { RunRecordService } from "./run-record-service.js";

export function resumeSystemPausedRuns(database: AuthorityDatabase, lifecycle: Pick<RunRecordService, "resumePaused">): void {
  database.withAuthorityTransaction(repositories => {
    for (const run of repositories.runs.listByPauseState("paused")) {
      const { pause, envelope: { runId }, version } = run;
      if (pause?.state !== "paused" || pause.origin === "operator" || interruptTransition(run, { kind: "resume" }).state === "refused") continue;
      if (repositories.writeIntents.listByRun(runId).some(intent => intent.status === "attempting" || intent.status === "parked")) continue;
      if (captureDelegationResume(repositories, runId)?.length !== 0) continue;
      requireLifecycleApplied(lifecycle.resumePaused({
        commandId: lifecycleCommandId("startup-resume", { runId, pauseCommandId: pause.commandId }),
        runId, expectedVersion: version,
      }));
    }
  });
}
