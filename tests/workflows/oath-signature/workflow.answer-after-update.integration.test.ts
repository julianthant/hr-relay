import { afterEach, expect, it, vi } from "vitest";
import * as buildId from "../../../src/backend/runtime/build-id.js";
import { FingerprintSchema } from "../../../src/rules/identity/ids.js";
import { createOathSignatureWorld } from "../../support/helpers/backend/oath-signature-world.js";
import { answerParkedSave, claimAnsweredRun, parkedSaveOf } from "../../support/helpers/backend/parked-save-answer.js";

const world = createOathSignatureWorld();
afterEach(async () => {
  vi.restoreAllMocks();
  await world.cleanup();
});

async function updatedAfterSave() {
  const f = await world.run({ failSave: "after" });
  const { database, clock, runId } = f;
  expect(database.authority.gateResults.listByRun(runId)).toEqual([]);
  const before = f.events.length;
  vi.spyOn(buildId, "currentBuildId").mockReturnValue(FingerprintSchema.parse("b".repeat(64)));
  const send = (type: Parameters<typeof answerParkedSave>[2]) =>
    expect(answerParkedSave({ database, clock, kernel: f.execution.kernel }, runId, type).state).toBe("applied");
  const answer = async (type: "Saved" | "recheck-write") => {
    send(type);
    const queued = database.authority.runs.get(runId);
    if (queued === undefined) throw new Error("Expected a queued signer");
    await f.execution.freshExecutor().execute(queued, new AbortController().signal);
  };
  return { database, runId, answer, markFailed: () => {
    send("fail-read-back");
    return claimAnsweredRun({ database, lifecycle: f.execution.lifecycle }, runId);
  }, original: parkedSaveOf(database, runId).intent, newEvents: () => f.events.slice(before) };
}

it.each(["Saved", "recheck-write"] as const)("keeps an Oath save parked without a read when %s is answered after a Relay update", async type => {
  const { database, runId, answer, original, newEvents } = await updatedAfterSave();
  await answer(type);
  const { intent } = parkedSaveOf(database, runId);
  expect(intent).toMatchObject({ generation: original.generation, currentAttemptId: original.currentAttemptId });
  expect(intent.recheck).toBeUndefined();
  if (type === "Saved") expect(intent.message).toBe("Saved cannot confirm a write parked by an earlier Relay build.");
  expect(newEvents()).toEqual([]);
  expect(database.authority.runResults.get(runId)).toBeUndefined();
});

it("ends an Oath run when Mark as failed is answered after a Relay update", async () => {
  const { database, runId, markFailed, original, newEvents } = await updatedAfterSave();
  expect(markFailed()).toEqual({ state: "refused", refusal: { reason: "none-eligible", cancellationSettled: true } });
  expect(database.authority.runs.get(runId)?.lifecycle).toMatchObject({ state: "terminal", outcome: "failed" });
  expect(database.authority.writeIntents.get(original.writeIntentId)).toMatchObject({
    status: "parked", generation: original.generation, currentAttemptId: original.currentAttemptId, bindingProofDigest: original.bindingProofDigest,
  });
  expect(newEvents()).toEqual([]);
});
