import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import { coldPreflightRecheckPort, type RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { queuedCheckControl } from "../../../../src/backend/runs/lifecycle/held-write-recheck.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import type { AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import type { AuthorityDatabase } from "../synthetic-storage-admission.js";

type ResumeSource = {
  database: AuthorityDatabase;
  service: RunRecordService;
  run: RunRecord;
  resolve: (id: string) => AnyWorkflowDescriptor | undefined;
  home: string;
  claim: () => void;
  intents: ReturnType<AuthorityRepositories["writeIntents"]["listByRun"]>;
  siblings: RunRecord[];
};

export function requireResumeSource({ database, service, run, resolve, home, claim, intents, siblings }: ResumeSource, command: string) {
  const { runId, workflow } = run.envelope;
  const transact = database.withAuthorityTransaction.bind(database);
  const intercept = vi.spyOn(database, "withAuthorityTransaction").mockImplementation(
    <Result>(work: (repositories: AuthorityRepositories) => Result) => transact(repositories => work({
      ...repositories, commandAudits: { ...repositories.commandAudits, findByCommand: id =>
        id === command ? undefined : repositories.commandAudits.findByCommand(id) },
    })));
  try {
    if (run.pause) {
      assert.equal(database.withAuthorityTransaction(repos => queuedCheckControl(repos, run, resolve(workflow))), "held");
      assert.equal(service.resumePaused({ commandId: randomUUID(), runId, expectedVersion: run.version }).state, "refused");
    } else {
      claim();
      assert.equal(coldPreflightRecheckPort(service).restoreColdPreflightRechecks([run], home), false);
    }
    assert.deepEqual(database.authority.runs.get(runId), run);
    assert.deepEqual(database.authority.writeIntents.listByRun(runId), intents);
    assert.deepEqual(database.authority.runs.listChildren(run.envelope.parent?.runId ?? runId), siblings);
  } finally { intercept.mockRestore(); }
}
