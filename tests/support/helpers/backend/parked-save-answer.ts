import { randomUUID } from "node:crypto";
import type { Clock } from "../../../../src/rules/time/clock.js";
import type { CommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import type { AuthorityDatabase } from "../synthetic-storage-admission.js";

export type ParkedSaveAnswer = "Saved" | "recheck-write" | "fail-read-back";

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
  const { run, intent } = parkedSaveOf(database, runId);
  return kernel.execute({ commandId: randomUUID(), requestedAt: clock.now().toISOString(), requestedBy: "local-operator",
    source: "dashboard", family: "run", type: answer === "Saved" ? "recheck-write" : answer,
    target: { runId, expectedVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation,
      writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest },
    payload: { occurrenceKeyDigest: intent.idempotencyKeyDigest, ...(answer === "Saved" ? { operatorConfirmedSaved: true } : {}) },
  });
}
