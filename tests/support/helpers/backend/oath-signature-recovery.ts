import { randomUUID } from "node:crypto";
import { createCommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import { createWriteResolutionExecutor } from "../../../../src/backend/runtime/writes/write-recovery.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import type { Clock } from "../../../../src/rules/time/clock.js";
import type { AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { testRunService, testRunContinuation } from "../../fixtures/run-lifecycle-fixtures.js";
import { NO_INTAKE_PROJECTIONS, UNSTORED_CONFIG_IDENTITY, UNWIRED_INTAKE_PARSER } from "../../fixtures/intake-kernel-seams.js";
import { unusedWorkerPool } from "./unused-worker-pool.js";

export function requestOathRecheck(input: { database: AuthorityDatabase; clock: Clock; parked: RunRecord; descriptor: AnyWorkflowDescriptor }) {
  const { database, clock, parked, descriptor } = input;
  if (parked.lifecycle.state !== "parked-write") throw new Error("Oath recheck fixture requires a parked write");
  const intent = database.authority.writeIntents.get(parked.lifecycle.writeIntentId);
  if (intent?.status !== "parked") throw new Error("Oath recheck fixture requires its parked intent");
  const descriptors = { resolve: (id: string) => id === descriptor.id ? descriptor : undefined };
  const ids = { uuid: randomUUID };
  const kernel = createCommandKernel({
    authority: database, lifecycle: testRunService(database, clock), clock, ids, appVersion: "0.1.0",
    descriptors, configIdentity: UNSTORED_CONFIG_IDENTITY, intakeParser: UNWIRED_INTAKE_PARSER,
    intakeProjections: NO_INTAKE_PROJECTIONS, workerRuntime: { pool: unusedWorkerPool() },
    writeResolution: createWriteResolutionExecutor({ ids, descriptors, continuation: testRunContinuation(database, clock) }),
  });
  const result = kernel.execute({ commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: LOCAL_OPERATOR_ACTOR_ID,
    source: "dashboard", family: "run", type: "recheck-write",
    target: { runId: parked.envelope.runId, expectedVersion: parked.version, writeIntentId: intent.writeIntentId,
      intentGeneration: intent.generation, writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest },
    payload: { occurrenceKeyDigest: intent.idempotencyKeyDigest },
  });
  if (result.state !== "applied") throw new Error("Oath recheck fixture must admit the operator's request");
}
