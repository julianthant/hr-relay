import { compileWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { defineTaskContract } from "../../../../src/models/task/task-contract.js";
import { UcpathSaveOathSignature } from "../../../../src/models/systems/ucpath/save-oath-signature.js";
import { oathSignatureWorkflow } from "../../../../src/workflows/oath-signature/workflow.js";
import { randomUUID } from "node:crypto";
import { createCommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import { createWriteResolutionExecutor } from "../../../../src/backend/runtime/writes/write-recovery.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import type { WriteIntentRecord } from "../../../../src/rules/write-safety/write-safety.js";
import type { Clock } from "../../../../src/rules/time/clock.js";
import type { AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { testRunService, testRunContinuation } from "../../fixtures/run-lifecycle-fixtures.js";
import { NO_INTAKE_PROJECTIONS, UNSTORED_CONFIG_IDENTITY, UNWIRED_INTAKE_PARSER } from "../../fixtures/intake-kernel-seams.js";
import { unusedWorkerPool } from "./unused-worker-pool.js";

type OathResolutionTarget = { database: AuthorityDatabase; clock: Clock; parked: RunRecord; descriptor: AnyWorkflowDescriptor;
  original?: Extract<WriteIntentRecord, { status: "parked" }> };
type OathAnswer = "Saved" | "recheck-write" | "resolve-write-absent" | "fail-read-back";

export function requestOathResolution(input: OathResolutionTarget, answer: OathAnswer) {
  const { database, clock, parked, descriptor } = input;
  if (parked.lifecycle.state !== "parked-write") throw new Error("Oath recheck fixture requires a parked write");
  const intent = input.original ?? database.authority.writeIntents.get(parked.lifecycle.writeIntentId);
  if (intent?.status !== "parked") throw new Error("Oath recheck fixture requires its parked intent");
  const descriptors = { resolve: (id: string) => id === descriptor.id ? descriptor : undefined };
  const ids = { uuid: randomUUID };
  const kernel = createCommandKernel({
    authority: database, lifecycle: testRunService(database, clock), clock, ids, appVersion: "0.1.0",
    descriptors, configIdentity: UNSTORED_CONFIG_IDENTITY, intakeParser: UNWIRED_INTAKE_PARSER,
    intakeProjections: NO_INTAKE_PROJECTIONS, workerRuntime: { pool: unusedWorkerPool() },
    writeResolution: createWriteResolutionExecutor({ ids, descriptors, continuation: testRunContinuation(database, clock) }),
  });
  return kernel.execute({ commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: LOCAL_OPERATOR_ACTOR_ID,
    source: "dashboard", family: "run", type: answer === "Saved" ? "recheck-write" : answer,
    target: { runId: parked.envelope.runId, expectedVersion: parked.version, writeIntentId: intent.writeIntentId,
      intentGeneration: intent.generation, writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest },
    payload: { occurrenceKeyDigest: intent.idempotencyKeyDigest, ...(answer === "Saved" ? { operatorConfirmedSaved: true } : {}) },
  });
}

export function requestOathRecheck(input: OathResolutionTarget) {
  const result = requestOathResolution(input, "recheck-write");
  if (result.state !== "applied") throw new Error("Oath recheck fixture must admit the operator's request");
}

export function staleOathResolutionDescriptor() {
  const { id, title, effect, input, output, errorCodes, subject, scenarios, writeSafety, example } = UcpathSaveOathSignature;
  const stale = defineTaskContract({ id, title, effect, input, output, errorCodes, subject, scenarios, example,
    writeSafety: { ...writeSafety, idempotency: { ...writeSafety.idempotency,
      recoveryAbsence: { kind: "operator-only", reason: "Previous signer recovery policy." } } } });
  const definition = oathSignatureWorkflow;
  const steps = definition.steps.map(([group, entries]) => [group, entries.map(entry => entry.id === "signature-save"
    ? { ...entry, commitContract: stale, contracts: entry.contracts.map(contract => contract.id === stale.id ? stale : contract) }
    : entry)] as const);
  const result = { ...definition.result, references: definition.result.references.map(reference =>
    steps.flatMap(([, entries]) => entries).find(entry => entry.id === reference.id) ?? reference) };
  return compileWorkflow({ ...definition, steps, result }).descriptor;
}
