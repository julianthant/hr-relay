import { randomUUID } from "node:crypto";
import type { Clock } from "../../../../src/rules/time/clock.js";
import type { CommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import type { AuthorityDatabase } from "../synthetic-storage-admission.js";
import type { RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { testWorkerLifetime } from "../../fixtures/run-lifecycle-fixtures.js";

type ParkedSaveAnswer = "Saved" | "recheck-write" | "resolve-write-absent" | "fail-read-back";

export function parkedSaveOf(database: AuthorityDatabase, runId: string) {
  const run = database.authority.runs.get(runId);
  if (run?.lifecycle.state !== "parked-write") throw new Error("Expected a run waiting on a save");
  const intent = database.authority.writeIntents.get(run.lifecycle.writeIntentId);
  if (intent?.status !== "parked") throw new Error("Expected a parked save");
  return { run, intent };
}

export function answerParkedSave(
  { database, kernel, clock }: { database: AuthorityDatabase; kernel: Pick<CommandKernel, "execute">; clock: Clock },
  runId: string,
  answer: ParkedSaveAnswer,
) {
  return kernel.execute(parkedSaveCommand(database, clock, runId, answer));
}

export function parkedSaveCommand(database: AuthorityDatabase, clock: Clock, runId: string, answer: ParkedSaveAnswer) {
  const { run, intent } = parkedSaveOf(database, runId);
  return { commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: "local-operator",
    source: "dashboard", family: "run", type: answer === "Saved" ? "recheck-write" : answer,
    target: { runId, expectedVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation,
      writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest },
    payload: { occurrenceKeyDigest: intent.idempotencyKeyDigest, ...(answer === "Saved" ? { operatorConfirmedSaved: true } : {}) },
  } as const;
}

export function claimAnsweredRun({ database, lifecycle }: { database: AuthorityDatabase; lifecycle: Pick<RunRecordService, "claimNext"> },
  runId: string, rootWorkflow?: string) {
  const run = database.authority.runs.get(runId);
  if (run?.lifecycle.state !== "queued") throw new Error("Expected an answered run in the queue");
  const active = database.authority.runtimeConfig.get();
  if (active === undefined) throw new Error("Expected an active runtime configuration");
  const { generation, settingsRevision, settingsFingerprint, configFingerprint } = active;
  const workflow = rootWorkflow ?? run.envelope.workflow;
  return lifecycle.claimNext({ commandId: randomUUID(), workflow, workerId: testWorkerLifetime(database, workflow, 1).workerId,
    runtimeConfig: { generation, settingsRevision, settingsFingerprint, configFingerprint } });
}
